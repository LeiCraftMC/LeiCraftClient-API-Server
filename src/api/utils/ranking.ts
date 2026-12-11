import {
	and,
	count,
	desc,
	eq,
	exists,
	gt,
	inArray,
	isNotNull,
	not,
	type SQL,
	sql,
} from "drizzle-orm";
import type { SQLiteColumn } from "drizzle-orm/sqlite-core";
import { DB } from "../../db";
import type { DrizzleDB } from "../../db/utils";
import { Logger } from "../../utils/logger";
import { CatalogQueries } from "./catalogViews";
import { CatalogSettings } from "./shared-models/catalogData";

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * Recommendation ranking of the catalog.
 *
 * Every product carries precomputed engagement counters (`like_count`, `use_count`,
 * `save_count`) and two scores (`score` for "Recommended", `trending_score` for "Trending"), so
 * listings sort on an index instead of aggregating on every request. {@link recompute} runs
 * every few minutes (cron); likes and follows also update their counter right away.
 *
 * - `score`: popularity (likes, current wearers, wardrobe saves, followers of the page — the
 *   official page counts like the most followed other page) on a log scale, plus a freshness
 *   boost for new items that fades over a few weeks, multiplied by
 *   the category weight (official > partner > community, see `CatalogSettings.RankingWeight`).
 * - `trending_score`: likes and saves of the last {@link TRENDING_WINDOW_DAYS} days, plus a short
 *   freshness boost, multiplied by the category weight.
 */
export class CatalogRanking {
	static readonly TRENDING_WINDOW_DAYS = 7;

	/** Recommendation boost for items of pages the user follows. */
	static readonly FOLLOWED_PAGE_BOOST = 1.5;

	static readonly WEIGHTS = {
		likes: 3,
		uses: 4,
		saves: 2,
		pageFollowers: 1.5,
		/** Freshness boost of a brand-new item; halves roughly every 10 days. */
		freshness: 6,
		freshnessDays: 14,
		trendingLikes: 3,
		trendingSaves: 2,
		trendingFreshness: 2,
		trendingFreshnessDays: 7,
	} as const;

	/** The ranking of one product from its counters. Pure, for the job and the tests. */
	static computeScores(input: CatalogRanking.ScoreInput, now = Date.now()) {
		const w = this.WEIGHTS;
		const weight = CatalogSettings.RankingWeight[input.category];
		const ageDays =
			input.published_at === null ? null : Math.max(0, (now - input.published_at) / DAY_MS);

		if (ageDays === null) {
			return { score: 0, trending_score: 0 };
		}

		const popularity =
			w.likes * Math.log1p(input.likes) +
			w.uses * Math.log1p(input.uses) +
			w.saves * Math.log1p(input.saves) +
			w.pageFollowers * Math.log1p(input.page_followers);
		const freshness = w.freshness * Math.exp(-ageDays / w.freshnessDays);

		const recent = w.trendingLikes * input.recent_likes + w.trendingSaves * input.recent_saves;
		const trendingFreshness = w.trendingFreshness * Math.exp(-ageDays / w.trendingFreshnessDays);

		return {
			score: round((1 + popularity + freshness) * weight),
			trending_score: round((3 * Math.log1p(recent) + trendingFreshness) * weight),
		};
	}

	/** Recounts likes, wearers, saves and followers and recomputes every product's scores. */
	static async recompute(now = Date.now()) {
		return await this.run(now, null);
	}

	/**
	 * Counters and scores of a few products right away, e.g. when one is published, so a new item
	 * ranks with its freshness boost instead of 0 until the next {@link recompute}.
	 */
	static async refreshProducts(productIDs: number[], now = Date.now()) {
		if (productIDs.length === 0) return { pages: 0, products: 0 };
		return await this.run(now, [...new Set(productIDs)]);
	}

	/**
	 * Ranks a just published, approved or restored product right away and returns its row with
	 * the new counters and scores. Best effort: the status change is already stored, so a failure
	 * here is only logged (the next {@link recompute} ranks the item) and the row comes back as is.
	 */
	static async rankNow(product: DB.Models.Product, now = Date.now()): Promise<DB.Models.Product> {
		try {
			await this.refreshProducts([product.id], now);
			return (
				(await DB.instance()
					.select()
					.from(DB.Tables.products)
					.where(eq(DB.Tables.products.id, product.id))
					.get()) ?? product
			);
		} catch (err: any) {
			Logger.error(`Ranking product ${product.id} failed:`, err?.message ?? err);
			return product;
		}
	}

	/** Rows written per transaction; the event loop gets a turn between batches. */
	private static readonly UPDATE_BATCH = 500;

	/**
	 * `only` null: every product and the page follower counts; otherwise just these products.
	 *
	 * bun:sqlite is synchronous, so every query blocks the server while it runs. The job keeps
	 * each step short and lets pending requests through in between: the counts come from
	 * covering `(product_id, created_at)` indexes, and the writes go out in batches.
	 */
	private static async run(now: number, only: number[] | null) {
		const db = DB.instance();
		const since = now - this.TRENDING_WINDOW_DAYS * DAY_MS;
		const forProducts = (column: SQLiteColumn) => (only ? inArray(column, only) : undefined);
		// Only the full job yields; a refresh of a few rows is over in a few milliseconds.
		const pause = only ? async () => {} : yieldToEventLoop;

		const likes = toMap(
			await db
				.select({ id: DB.Tables.productLikes.product_id, value: count() })
				.from(DB.Tables.productLikes)
				.where(forProducts(DB.Tables.productLikes.product_id))
				.groupBy(DB.Tables.productLikes.product_id)
				.all(),
		);
		await pause();
		const recentLikes = toMap(
			await db
				.select({ id: DB.Tables.productLikes.product_id, value: count() })
				.from(DB.Tables.productLikes)
				.where(
					and(
						gt(DB.Tables.productLikes.created_at, since),
						forProducts(DB.Tables.productLikes.product_id),
					),
				)
				.groupBy(DB.Tables.productLikes.product_id)
				.all(),
		);
		await pause();
		const saves = toMap(
			await db
				.select({ id: DB.Tables.wardrobeItems.product_id, value: count() })
				.from(DB.Tables.wardrobeItems)
				.where(forProducts(DB.Tables.wardrobeItems.product_id))
				.groupBy(DB.Tables.wardrobeItems.product_id)
				.all(),
		);
		await pause();
		const recentSaves = toMap(
			await db
				.select({ id: DB.Tables.wardrobeItems.product_id, value: count() })
				.from(DB.Tables.wardrobeItems)
				.where(
					and(
						gt(DB.Tables.wardrobeItems.created_at, since),
						forProducts(DB.Tables.wardrobeItems.product_id),
					),
				)
				.groupBy(DB.Tables.wardrobeItems.product_id)
				.all(),
		);
		await pause();
		const capeUses = await db
			.select({ id: DB.Tables.minecraftAccounts.cape_product_id, value: count() })
			.from(DB.Tables.minecraftAccounts)
			.where(
				and(
					isNotNull(DB.Tables.minecraftAccounts.cape_product_id),
					forProducts(DB.Tables.minecraftAccounts.cape_product_id),
				),
			)
			.groupBy(DB.Tables.minecraftAccounts.cape_product_id)
			.all();
		await pause();
		const cosmeticUses = await db
			.select({ id: DB.Tables.equippedCosmetics.product_id, value: count() })
			.from(DB.Tables.equippedCosmetics)
			.where(forProducts(DB.Tables.equippedCosmetics.product_id))
			.groupBy(DB.Tables.equippedCosmetics.product_id)
			.all();
		const uses = toMap([
			...capeUses.filter((row): row is { id: number; value: number } => row.id !== null),
			...cosmeticUses,
		]);
		await pause();

		const pages = await db
			.select({
				id: DB.Tables.pages.id,
				category: DB.Tables.pages.category,
				follower_count: DB.Tables.pages.follower_count,
			})
			.from(DB.Tables.pages)
			.all();
		const pagesByID = new Map(pages.map((page) => [page.id, page]));

		// A full run recounts the followers; a refresh trusts the live counters.
		const followers = only
			? new Map(pages.map((page) => [page.id, page.follower_count]))
			: toMap(
					await db
						.select({ id: DB.Tables.pageFollows.page_id, value: count() })
						.from(DB.Tables.pageFollows)
						.groupBy(DB.Tables.pageFollows.page_id)
						.all(),
				);
		// Everyone follows the official page by default, so its own count mostly measures the
		// number of accounts: it counts as the most followed of the other pages instead.
		const mostFollowed = Math.max(
			0,
			...pages
				.filter((page) => page.category !== "official")
				.map((page) => followers.get(page.id) ?? 0),
		);
		await pause();

		const products = await db
			.select({
				id: DB.Tables.products.id,
				page_id: DB.Tables.products.page_id,
				status: DB.Tables.products.status,
				published_at: DB.Tables.products.published_at,
				like_count: DB.Tables.products.like_count,
				use_count: DB.Tables.products.use_count,
				save_count: DB.Tables.products.save_count,
				score: DB.Tables.products.score,
				trending_score: DB.Tables.products.trending_score,
			})
			.from(DB.Tables.products)
			.where(forProducts(DB.Tables.products.id))
			.all();

		const pageUpdates = only
			? []
			: pages
					.map((page) => ({ id: page.id, follower_count: followers.get(page.id) ?? 0 }))
					.filter((update) => update.follower_count !== pagesByID.get(update.id)?.follower_count);

		const productUpdates: CatalogRanking.ProductUpdate[] = [];
		for (const product of products) {
			const page = pagesByID.get(product.page_id);
			if (!page) continue;

			const counters = {
				like_count: likes.get(product.id) ?? 0,
				use_count: uses.get(product.id) ?? 0,
				save_count: saves.get(product.id) ?? 0,
			};
			const scores =
				product.status === "published"
					? this.computeScores(
							{
								category: page.category,
								published_at: product.published_at,
								likes: counters.like_count,
								uses: counters.use_count,
								saves: counters.save_count,
								// The official page ranks like the most followed other page, so following
								// never lifts other pages above it and its default follows lift nothing.
								page_followers: page.category === "official" ? mostFollowed : (followers.get(page.id) ?? 0),
								recent_likes: recentLikes.get(product.id) ?? 0,
								recent_saves: recentSaves.get(product.id) ?? 0,
							},
							now,
						)
					: { score: 0, trending_score: 0 };

			const update = { id: product.id, ...counters, ...scores };
			if (
				update.like_count !== product.like_count ||
				update.use_count !== product.use_count ||
				update.save_count !== product.save_count ||
				update.score !== product.score ||
				update.trending_score !== product.trending_score
			) {
				productUpdates.push(update);
			}
		}

		// Synchronous callbacks: drizzle's bun-sqlite driver runs each as one real transaction (one
		// commit per batch instead of one per row). Batches commit on their own; the values are
		// derived, so a run cut short is simply completed by the next one.
		const updatePage = db
			.update(DB.Tables.pages)
			.set({ follower_count: sql`${sql.placeholder("follower_count")}` })
			.where(eq(DB.Tables.pages.id, sql.placeholder("id")))
			.prepare();
		const updateProduct = db
			.update(DB.Tables.products)
			.set({
				like_count: sql`${sql.placeholder("like_count")}`,
				use_count: sql`${sql.placeholder("use_count")}`,
				save_count: sql`${sql.placeholder("save_count")}`,
				score: sql`${sql.placeholder("score")}`,
				trending_score: sql`${sql.placeholder("trending_score")}`,
			})
			.where(eq(DB.Tables.products.id, sql.placeholder("id")))
			.prepare();

		db.transaction(() => {
			for (const update of pageUpdates) updatePage.run(update);
		});
		for (let start = 0; start < productUpdates.length; start += this.UPDATE_BATCH) {
			await pause();
			const batch = productUpdates.slice(start, start + this.UPDATE_BATCH);
			db.transaction(() => {
				for (const update of batch) updateProduct.run({ ...update });
			});
		}

		return { pages: pageUpdates.length, products: productUpdates.length };
	}

	/** Adds `delta` to a product's like counter right away (the job recounts it later). */
	static async adjustLikeCount(productID: number, delta: 1 | -1, tx: DrizzleDB = DB.instance()) {
		const row = await tx
			.update(DB.Tables.products)
			.set({ like_count: sql`max(0, ${DB.Tables.products.like_count} + ${delta})` })
			.where(eq(DB.Tables.products.id, productID))
			.returning({ like_count: DB.Tables.products.like_count })
			.get();
		return row?.like_count ?? 0;
	}

	/** Adds `delta` to a page's follower counter right away (the job recounts it later). */
	static async adjustFollowerCount(pageID: number, delta: 1 | -1, tx: DrizzleDB = DB.instance()) {
		const row = await tx
			.update(DB.Tables.pages)
			.set({ follower_count: sql`max(0, ${DB.Tables.pages.follower_count} + ${delta})` })
			.where(eq(DB.Tables.pages.id, pageID))
			.returning({ follower_count: DB.Tables.pages.follower_count })
			.get();
		return row?.follower_count ?? 0;
	}

	/**
	 * Recommended listed products. For a signed-in user, items of followed pages rank higher and
	 * items already theirs (saved to the wardrobe, or an exclusive they own) are left out. At most a few items per page, so one big page
	 * can't fill the whole row.
	 */
	static async recommend(options: {
		userID: number | null;
		limit: number;
		type?: CatalogSettings.ProductType;
	}) {
		const { userID, limit } = options;

		const conditions: Array<SQL | undefined> = [CatalogQueries.listedPublicProduct()];
		if (options.type) {
			conditions.push(eq(DB.Tables.products.type, options.type));
		}

		let rank: SQL = sql`${DB.Tables.products.score}`;
		if (userID !== null) {
			const followsPage = exists(
				DB.instance()
					.select({ one: sql`1` })
					.from(DB.Tables.pageFollows)
					.where(
						and(
							eq(DB.Tables.pageFollows.user_id, userID),
							eq(DB.Tables.pageFollows.page_id, DB.Tables.products.page_id),
						),
					),
			);
			rank = sql`${DB.Tables.products.score} * (CASE WHEN ${followsPage} THEN ${this.FOLLOWED_PAGE_BOOST} ELSE 1 END)`;

			conditions.push(
				not(
					exists(
						DB.instance()
							.select({ one: sql`1` })
							.from(DB.Tables.wardrobeItems)
							.where(
								and(
									eq(DB.Tables.wardrobeItems.user_id, userID),
									eq(DB.Tables.wardrobeItems.product_id, DB.Tables.products.id),
								),
							),
					),
				),
				not(
					exists(
						DB.instance()
							.select({ one: sql`1` })
							.from(DB.Tables.userItems)
							.where(
								and(
									eq(DB.Tables.userItems.user_id, userID),
									eq(DB.Tables.userItems.product_id, DB.Tables.products.id),
								),
							),
					),
				),
			);
		}

		const candidates = await DB.instance()
			.select({ product: DB.Tables.products })
			.from(DB.Tables.products)
			.innerJoin(DB.Tables.pages, eq(DB.Tables.pages.id, DB.Tables.products.page_id))
			.where(and(...conditions))
			.orderBy(desc(rank), desc(DB.Tables.products.published_at), desc(DB.Tables.products.id))
			.limit(limit * 4)
			.all();

		return diversify(
			candidates.map((row) => row.product),
			limit,
		);
	}
}

export namespace CatalogRanking {
	export interface ScoreInput {
		category: CatalogSettings.Category;
		published_at: number | null;
		likes: number;
		uses: number;
		saves: number;
		page_followers: number;
		recent_likes: number;
		recent_saves: number;
	}

	export interface ProductUpdate {
		id: number;
		like_count: number;
		use_count: number;
		save_count: number;
		score: number;
		trending_score: number;
	}
}

function toMap(rows: Array<{ id: number; value: number }>) {
	const map = new Map<number, number>();
	for (const row of rows) {
		map.set(row.id, (map.get(row.id) ?? 0) + row.value);
	}
	return map;
}

/**
 * Two decimals: unchanged rankings compare equal, so the job skips their rows. Finer steps would
 * rewrite nearly every young item on each run, only because its freshness boost faded a little.
 */
function round(value: number) {
	return Math.round(value * 100) / 100;
}

/** Lets pending requests run (bun:sqlite blocks the event loop while a query runs). */
function yieldToEventLoop() {
	return new Promise<void>((resolve) => setImmediate(resolve));
}

/**
 * Keeps the ranked order but takes at most `ceil(limit / 4)` (min. 2) items per page first, then
 * fills up with the skipped ones.
 */
function diversify<T extends { page_id: number }>(ranked: T[], limit: number) {
	const perPage = Math.max(2, Math.ceil(limit / 4));
	const taken = new Map<number, number>();
	const picked: T[] = [];
	const skipped: T[] = [];

	for (const item of ranked) {
		if (picked.length >= limit) break;
		const n = taken.get(item.page_id) ?? 0;
		if (n < perPage) {
			picked.push(item);
			taken.set(item.page_id, n + 1);
		} else {
			skipped.push(item);
		}
	}

	return [...picked, ...skipped].slice(0, limit);
}
