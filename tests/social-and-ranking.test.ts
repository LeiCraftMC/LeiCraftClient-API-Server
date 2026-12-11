import { afterAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import { DefaultFollows } from "../src/api/utils/follows";
import { CatalogRanking } from "../src/api/utils/ranking";
import { AccountFollowsModel } from "../src/api/versions/v1/routes/account/follows/model";
import { AccountLikesModel } from "../src/api/versions/v1/routes/account/likes/model";
import { CatalogModel } from "../src/api/versions/v1/routes/catalog/model";
import { StudioPagesModel } from "../src/api/versions/v1/routes/studio/pages/model";
import { StudioProductsModel } from "../src/api/versions/v1/routes/studio/pages/products/model";
import { DB } from "../src/db";
import { makeAPIRequest } from "./helpers/api";
import { loginWithDiscord } from "./helpers/flows";
import {
	nextDiscordID,
	seedMinecraftAccount,
	seedPage,
	seedProduct,
	seedUser,
	seedUserWithSession,
} from "./helpers/seed";

const DAY_MS = 24 * 60 * 60 * 1000;

// The official page this file had to create; removed again at the end, because
// "there is only one official page" (studio-and-catalog) must be able to create it.
let createdOfficialPageID: number | null = null;

afterAll(async () => {
	if (createdOfficialPageID !== null) {
		await DB.instance().delete(DB.Tables.pages).where(eq(DB.Tables.pages.id, createdOfficialPageID));
	}
});

/** The single official page (one may already exist from other test files). */
async function officialPage() {
	const existing = await DB.instance()
		.select()
		.from(DB.Tables.pages)
		.where(eq(DB.Tables.pages.category, "official"))
		.get();
	if (existing) return existing;

	const page = await seedPage("official", null);
	createdOfficialPageID = page.id;
	return page;
}

async function setScores(scores: Array<[productID: number, score: number]>) {
	for (const [id, score] of scores) {
		await DB.instance()
			.update(DB.Tables.products)
			.set({ score })
			.where(eq(DB.Tables.products.id, id));
	}
}

describe("Likes", () => {
	test("liking is idempotent and counted", async () => {
		const page = await seedPage("partner", null);
		const { product } = await seedProduct(page.id, "cape");
		const alice = await seedUserWithSession();
		const bob = await seedUserWithSession();

		const first = await makeAPIRequest(`/v1/account/likes/${product.id}`, {
			method: "PUT",
			authToken: alice.token,
			expectedBodySchema: AccountLikesModel.Toggle.Response,
		});
		expect(first).toEqual({ product_id: product.id, liked: true, like_count: 1 });

		// twice changes nothing
		const again = await makeAPIRequest(`/v1/account/likes/${product.id}`, {
			method: "PUT",
			authToken: alice.token,
		});
		expect(again.like_count).toBe(1);

		const second = await makeAPIRequest(`/v1/account/likes/${product.id}`, {
			method: "PUT",
			authToken: bob.token,
		});
		expect(second.like_count).toBe(2);

		const view = await makeAPIRequest(`/v1/catalog/products/${product.id}`, {
			expectedBodySchema: CatalogModel.GetProduct.Response,
		});
		expect(view.like_count).toBe(2);

		const ids = await makeAPIRequest("/v1/account/likes/ids", {
			authToken: alice.token,
			expectedBodySchema: AccountLikesModel.GetIDs.Response,
		});
		expect(ids).toContain(product.id);

		const liked = await makeAPIRequest("/v1/account/likes", {
			authToken: alice.token,
			expectedBodySchema: AccountLikesModel.GetAll.Response,
		});
		expect(liked[0]?.product.id).toBe(product.id);
		expect(liked[0]?.page.id).toBe(page.id);

		const removed = await makeAPIRequest(`/v1/account/likes/${product.id}`, {
			method: "DELETE",
			authToken: alice.token,
		});
		expect(removed).toEqual({ product_id: product.id, liked: false, like_count: 1 });

		const removedAgain = await makeAPIRequest(`/v1/account/likes/${product.id}`, {
			method: "DELETE",
			authToken: alice.token,
		});
		expect(removedAgain.like_count).toBe(1);
	});

	test("only public products can be liked, but a like can always be removed", async () => {
		const user = await seedUserWithSession();
		const page = await seedPage("community", null);
		const { product: draft } = await seedProduct(page.id, "cape", { status: "draft" });
		await makeAPIRequest(
			`/v1/account/likes/${draft.id}`,
			{ method: "PUT", authToken: user.token },
			404,
		);

		const unreviewed = await seedPage("community", null, { reviewed_at: null });
		const { product: hidden } = await seedProduct(unreviewed.id, "cape");
		await makeAPIRequest(
			`/v1/account/likes/${hidden.id}`,
			{ method: "PUT", authToken: user.token },
			404,
		);

		const { product } = await seedProduct(page.id, "cape");
		await makeAPIRequest(`/v1/account/likes/${product.id}`, { method: "PUT", authToken: user.token });
		await DB.instance()
			.update(DB.Tables.products)
			.set({ status: "disabled" })
			.where(eq(DB.Tables.products.id, product.id));
		const removed = await makeAPIRequest(`/v1/account/likes/${product.id}`, {
			method: "DELETE",
			authToken: user.token,
		});
		// no count for a product that isn't public, and unknown ids look the same
		expect(removed).toEqual({ product_id: product.id, liked: false, like_count: null });
		const unknown = await makeAPIRequest(`/v1/account/likes/999999999`, {
			method: "DELETE",
			authToken: user.token,
		});
		expect(unknown).toEqual({ product_id: 999999999, liked: false, like_count: null });
	});

	test("likes need a website session", async () => {
		const page = await seedPage("partner", null);
		const { product } = await seedProduct(page.id, "cape");
		await makeAPIRequest(`/v1/account/likes/${product.id}`, { method: "PUT" }, 401);
	});
});

describe("Follows", () => {
	test("every public page can be followed, the official page too", async () => {
		const user = await seedUserWithSession();
		const other = await seedUserWithSession();
		const partner = await seedPage("partner", null);
		const community = await seedPage("community", null);

		const followed = await makeAPIRequest(`/v1/account/follows/${partner.id}`, {
			method: "PUT",
			authToken: user.token,
			expectedBodySchema: AccountFollowsModel.Toggle.Response,
		});
		expect(followed).toEqual({ page_id: partner.id, following: true, follower_count: 1 });
		await makeAPIRequest(`/v1/account/follows/${partner.id}`, {
			method: "PUT",
			authToken: user.token,
		});
		const second = await makeAPIRequest(`/v1/account/follows/${partner.id}`, {
			method: "PUT",
			authToken: other.token,
		});
		expect(second.follower_count).toBe(2);

		await makeAPIRequest(`/v1/account/follows/${community.id}`, {
			method: "PUT",
			authToken: user.token,
		});

		// seeded users skip the login, so they don't follow the official page yet
		const official = await officialPage();
		const followedOfficial = await makeAPIRequest(`/v1/account/follows/${official.id}`, {
			method: "PUT",
			authToken: user.token,
			expectedBodySchema: AccountFollowsModel.Toggle.Response,
		});
		expect(followedOfficial.following).toBe(true);

		const page = await makeAPIRequest(`/v1/catalog/pages/${partner.id}`, {
			expectedBodySchema: CatalogModel.GetPage.Response,
		});
		expect(page.follower_count).toBe(2);

		const ids = await makeAPIRequest("/v1/account/follows/ids", { authToken: user.token });
		expect(ids).toEqual(expect.arrayContaining([partner.id, community.id, official.id]));

		const list = await makeAPIRequest("/v1/account/follows", {
			authToken: user.token,
			expectedBodySchema: AccountFollowsModel.GetAll.Response,
		});
		expect(list.map((entry) => entry.page.id)).toEqual([official.id, community.id, partner.id]);

		const unfollowed = await makeAPIRequest(`/v1/account/follows/${partner.id}`, {
			method: "DELETE",
			authToken: user.token,
		});
		expect(unfollowed).toEqual({ page_id: partner.id, following: false, follower_count: 1 });
	});

	test("a new account follows the official page, and unfollowing it sticks", async () => {
		const official = await officialPage();
		const followersOf = async () =>
			(
				await DB.instance()
					.select({ follower_count: DB.Tables.pages.follower_count })
					.from(DB.Tables.pages)
					.where(eq(DB.Tables.pages.id, official.id))
					.get()
			)?.follower_count;
		const before = await followersOf();

		const discordID = nextDiscordID();
		const first = await loginWithDiscord({ id: discordID });
		const ids = await makeAPIRequest("/v1/account/follows/ids", { authToken: first.token });
		expect(ids).toContain(official.id);
		expect(await followersOf()).toBe((before ?? 0) + 1);

		await makeAPIRequest(`/v1/account/follows/${official.id}`, {
			method: "DELETE",
			authToken: first.token,
		});
		const second = await loginWithDiscord({ id: discordID });
		const after = await makeAPIRequest("/v1/account/follows/ids", { authToken: second.token });
		expect(after).not.toContain(official.id);
		expect(await followersOf()).toBe(before);
	});

	test("hidden and unreviewed pages can't be followed", async () => {
		const user = await seedUserWithSession();
		const hidden = await seedPage("partner", null, { status: "hidden" });
		const unreviewed = await seedPage("community", null, { reviewed_at: null });
		await makeAPIRequest(
			`/v1/account/follows/${hidden.id}`,
			{ method: "PUT", authToken: user.token },
			404,
		);
		await makeAPIRequest(
			`/v1/account/follows/${unreviewed.id}`,
			{ method: "PUT", authToken: user.token },
			404,
		);
		const unfollowed = await makeAPIRequest(`/v1/account/follows/${hidden.id}`, {
			method: "DELETE",
			authToken: user.token,
		});
		expect(unfollowed).toEqual({ page_id: hidden.id, following: false, follower_count: null });
	});

	test("the feed shows listed items of followed pages, newest first", async () => {
		const user = await seedUserWithSession();
		const followedPage = await seedPage("community", null);
		const otherPage = await seedPage("community", null);

		const { product: older } = await seedProduct(followedPage.id, "cape");
		const { product: newer } = await seedProduct(followedPage.id, "cosmetic");
		const { product: unlisted } = await seedProduct(followedPage.id, "cape", { listed: false });
		const { product: elsewhere } = await seedProduct(otherPage.id, "cape");
		await DB.instance()
			.update(DB.Tables.products)
			.set({ published_at: Date.now() - DAY_MS })
			.where(eq(DB.Tables.products.id, older.id));

		await makeAPIRequest(`/v1/account/follows/${followedPage.id}`, {
			method: "PUT",
			authToken: user.token,
		});

		const feed = await makeAPIRequest("/v1/account/follows/feed", {
			authToken: user.token,
			expectedBodySchema: AccountFollowsModel.GetFeed.Response,
		});
		const ids = feed.map((entry) => entry.product.id);
		expect(ids).toEqual([newer.id, older.id]);
		expect(ids).not.toContain(unlisted.id);
		expect(ids).not.toContain(elsewhere.id);
		expect(feed[0]?.page.slug).toBe(followedPage.slug);

		const capes = await makeAPIRequest("/v1/account/follows/feed?type=cape", {
			authToken: user.token,
		});
		expect(capes.map((entry: any) => entry.product.id)).toEqual([older.id]);
	});
});

describe("Ranking", () => {
	const base = {
		published_at: Date.now() - 60 * DAY_MS,
		likes: 5,
		uses: 5,
		saves: 5,
		page_followers: 5,
		recent_likes: 1,
		recent_saves: 1,
	};

	test("official ranks a bit above partner, partner a bit above community", () => {
		const official = CatalogRanking.computeScores({ ...base, category: "official" });
		const partner = CatalogRanking.computeScores({ ...base, category: "partner" });
		const community = CatalogRanking.computeScores({ ...base, category: "community" });
		expect(official.score).toBeGreaterThan(partner.score);
		expect(partner.score).toBeGreaterThan(community.score);
		expect(official.trending_score).toBeGreaterThan(community.trending_score);

		// "a bit": clearly more engagement beats the category
		const popularCommunity = CatalogRanking.computeScores({
			...base,
			category: "community",
			likes: 50,
			uses: 50,
		});
		expect(popularCommunity.score).toBeGreaterThan(official.score);
	});

	test("new items get a fading boost; unpublished items score 0", () => {
		const now = Date.now();
		const fresh = CatalogRanking.computeScores(
			{ ...base, category: "partner", published_at: now },
			now,
		);
		const old = CatalogRanking.computeScores({ ...base, category: "partner" }, now);
		expect(fresh.score).toBeGreaterThan(old.score);
		expect(
			CatalogRanking.computeScores({ ...base, category: "partner", published_at: null }),
		).toEqual({
			score: 0,
			trending_score: 0,
		});
	});

	test("recompute counts likes, wearers, saves and followers", async () => {
		const page = await seedPage("partner", null);
		const { product: cape } = await seedProduct(page.id, "cape");
		const { product: cosmetic } = await seedProduct(page.id, "cosmetic");

		const users = await Promise.all([1, 2, 3].map(() => seedUserWithSession()));
		for (const user of users) {
			await DB.instance()
				.insert(DB.Tables.productLikes)
				.values({ user_id: user.user.id, product_id: cape.id });
			await DB.instance()
				.insert(DB.Tables.pageFollows)
				.values({ user_id: user.user.id, page_id: page.id });
		}
		await DB.instance()
			.insert(DB.Tables.wardrobeItems)
			.values({ user_id: users[0]!.user.id, product_id: cape.id });
		await seedMinecraftAccount(users[0]!.user.id, { cape_product_id: cape.id });
		await seedMinecraftAccount(null, { cape_product_id: cape.id });
		const wearer = await seedMinecraftAccount(users[1]!.user.id);
		await DB.instance()
			.insert(DB.Tables.equippedCosmetics)
			.values({ minecraft_account_id: wearer.id, product_id: cosmetic.id });

		const now = Date.now();
		await CatalogRanking.recompute(now);

		const rows = await DB.instance()
			.select()
			.from(DB.Tables.products)
			.where(inArray(DB.Tables.products.id, [cape.id, cosmetic.id]))
			.all();
		const byID = new Map(rows.map((row) => [row.id, row]));
		expect(byID.get(cape.id)).toMatchObject({ like_count: 3, use_count: 2, save_count: 1 });
		expect(byID.get(cosmetic.id)).toMatchObject({ like_count: 0, use_count: 1, save_count: 0 });
		expect(byID.get(cape.id)!.score).toBeGreaterThan(byID.get(cosmetic.id)!.score);
		expect(byID.get(cape.id)!.trending_score).toBeGreaterThan(byID.get(cosmetic.id)!.trending_score);

		const updatedPage = await DB.instance()
			.select()
			.from(DB.Tables.pages)
			.where(eq(DB.Tables.pages.id, page.id))
			.get();
		expect(updatedPage?.follower_count).toBe(3);

		// a second run at the same moment with nothing new writes nothing at all
		const second = await CatalogRanking.recompute(now);
		expect(second).toEqual({ pages: 0, products: 0 });
	});

	test("featured = score in the shop, the members' order inside a page", async () => {
		const tag = `rank${randomUUID().slice(0, 8)}`;
		const official = await officialPage();
		const partner = await seedPage("partner", null);
		const community = await seedPage("community", null);

		const { product: o } = await seedProduct(official.id, "cape", { name: `${tag} official` });
		const { product: p } = await seedProduct(partner.id, "cape", { name: `${tag} partner` });
		const { product: c } = await seedProduct(community.id, "cape", { name: `${tag} community` });

		// every account follows the official page (as after its creation); that lifts its items no
		// higher than the most followed other page
		await Promise.all(Array.from({ length: 100 }, () => seedUser()));
		await DefaultFollows.forOfficialPage(official.id);

		// the partner page is followed; the official page still comes first
		const followers = await Promise.all([1, 2, 3].map(() => seedUserWithSession()));
		for (const follower of followers) {
			await makeAPIRequest(`/v1/account/follows/${partner.id}`, {
				method: "PUT",
				authToken: follower.token,
			});
		}

		await CatalogRanking.recompute();
		const featured = await makeAPIRequest(`/v1/catalog/products?search=${tag}`, {
			expectedBodySchema: CatalogModel.GetProducts.Response,
		});
		expect(featured.map((product) => product.id)).toEqual([o.id, p.id, c.id]);

		// enough likes lift the community item to the top, and to the top of "likes"
		const fans = await Promise.all([1, 2, 3, 4, 5, 6].map(() => seedUserWithSession()));
		for (const fan of fans) {
			await makeAPIRequest(`/v1/account/likes/${c.id}`, { method: "PUT", authToken: fan.token });
		}
		await CatalogRanking.recompute();

		const reranked = await makeAPIRequest(`/v1/catalog/products?search=${tag}`);
		expect(reranked[0].id).toBe(c.id);
		const byLikes = await makeAPIRequest(`/v1/catalog/products?search=${tag}&order=likes`);
		expect(byLikes[0].id).toBe(c.id);
		const trending = await makeAPIRequest(`/v1/catalog/products?search=${tag}&order=trending`);
		expect(trending[0].id).toBe(c.id);

		// inside a page the members' sort order wins over the score
		const { product: first } = await seedProduct(partner.id, "cape", { name: `${tag} first` });
		await DB.instance()
			.update(DB.Tables.products)
			.set({ sort_order: -1 })
			.where(eq(DB.Tables.products.id, first.id));
		await setScores([[first.id, 0]]);
		const inPage = await makeAPIRequest(`/v1/catalog/products?page_id=${partner.id}`);
		expect(inPage[0].id).toBe(first.id);
	});

	test("community pages can be ordered by followers", async () => {
		const tag = `fol${randomUUID().slice(0, 8)}`;
		const quiet = await seedPage("community", null, { name: `${tag} quiet` });
		const popular = await seedPage("community", null, { name: `${tag} popular` });
		await seedProduct(quiet.id, "cape");
		await seedProduct(popular.id, "cape");
		await DB.instance()
			.update(DB.Tables.pages)
			.set({ follower_count: 10 })
			.where(eq(DB.Tables.pages.id, popular.id));

		const pages = await makeAPIRequest(
			`/v1/catalog/pages?category=community&search=${tag}&order=followers`,
		);
		expect(pages.map((page: any) => page.id)).toEqual([popular.id, quiet.id]);
	});
});

describe("Recommendations", () => {
	test("personal: followed pages rank higher, wardrobe items are left out", async () => {
		const user = await seedUserWithSession();
		const pageA = await seedPage("partner", null);
		const pageB = await seedPage("partner", null);
		const { product: a } = await seedProduct(pageA.id, "cape");
		const { product: b } = await seedProduct(pageB.id, "cape");
		const { product: saved } = await seedProduct(pageA.id, "cape");

		// far above everything else in the shared test database
		await setScores([
			[a.id, 1_000_100],
			[b.id, 1_000_000],
			[saved.id, 2_000_000],
		]);

		const anonymous = await makeAPIRequest("/v1/catalog/recommendations?limit=3", {
			expectedBodySchema: CatalogModel.GetRecommendations.Response,
		});
		expect(anonymous.map((product) => product.id)).toEqual([saved.id, a.id, b.id]);

		await makeAPIRequest(`/v1/account/follows/${pageB.id}`, { method: "PUT", authToken: user.token });
		await DB.instance()
			.insert(DB.Tables.wardrobeItems)
			.values({ user_id: user.user.id, product_id: saved.id });

		const personal = await makeAPIRequest("/v1/catalog/recommendations?limit=2", {
			authToken: user.token,
		});
		expect(personal.map((product: any) => product.id)).toEqual([b.id, a.id]);

		await setScores([
			[a.id, 0],
			[b.id, 0],
			[saved.id, 0],
		]);
	});

	test("one page can't fill the whole row", async () => {
		const big = await seedPage("partner", null);
		const small = await seedPage("partner", null);
		const bigItems = await Promise.all([1, 2, 3, 4, 5].map(() => seedProduct(big.id, "cape")));
		const { product: smallItem } = await seedProduct(small.id, "cape");

		await setScores([
			...bigItems.map(({ product }, index): [number, number] => [product.id, 3_000_000 - index]),
			[smallItem.id, 2_000_000],
		]);

		const row = await makeAPIRequest("/v1/catalog/recommendations?limit=4");
		const ids = row.map((product: any) => product.id);
		expect(ids).toHaveLength(4);
		expect(ids.slice(0, 3)).toContain(smallItem.id);

		await setScores([
			...bigItems.map(({ product }): [number, number] => [product.id, 0]),
			[smallItem.id, 0],
		]);
	});
});

describe("Ranking on publish", () => {
	test("a published item is ranked right away, not only at the next ranking run", async () => {
		const owner = await seedUserWithSession();
		const page = await seedPage("partner", owner.user.id);
		const { product } = await seedProduct(page.id, "cape", { status: "draft" });
		expect(product.score).toBe(0);

		await makeAPIRequest(`/v1/studio/pages/${page.id}/products/${product.id}/publish`, {
			method: "POST",
			authToken: owner.token,
		});

		const row = await DB.instance()
			.select()
			.from(DB.Tables.products)
			.where(eq(DB.Tables.products.id, product.id))
			.get();
		expect(row?.status).toBe("published");
		// with the freshness boost of a new item
		expect(row!.score).toBeGreaterThan(5);
	});

	test("owned exclusives are not recommended to their owner", async () => {
		const user = await seedUserWithSession();
		const page = await seedPage("partner", null);
		const { product: owned } = await seedProduct(page.id, "cape", { availability: "exclusive" });
		await DB.instance()
			.insert(DB.Tables.userItems)
			.values({ user_id: user.user.id, product_id: owned.id, source: "grant" });
		await setScores([[owned.id, 5_000_000]]);

		const anonymous = await makeAPIRequest("/v1/catalog/recommendations?limit=1");
		expect(anonymous[0].id).toBe(owned.id);
		const personal = await makeAPIRequest("/v1/catalog/recommendations?limit=5", {
			authToken: user.token,
		});
		expect(personal.map((product: any) => product.id)).not.toContain(owned.id);

		await setScores([[owned.id, 0]]);
	});
});

describe("Studio page list", () => {
	test("admins see their own pages and the official page, not every page", async () => {
		const admin = await seedUserWithSession("admin");
		const official = await officialPage();
		const own = await seedPage("partner", admin.user.id);
		const foreign = await seedPage("partner", null);
		const someonesCommunity = await seedPage("community", (await seedUserWithSession()).user.id);

		const pages = await makeAPIRequest("/v1/studio/pages", {
			authToken: admin.token,
			expectedBodySchema: StudioPagesModel.GetAll.Response,
		});
		const ids = pages.map((page) => page.id);
		expect(ids).toContain(official.id);
		expect(ids).toContain(own.id);
		expect(ids).not.toContain(foreign.id);
		expect(ids).not.toContain(someonesCommunity.id);

		// other pages stay reachable by id
		await makeAPIRequest(`/v1/studio/pages/${foreign.id}`, { authToken: admin.token }, 200);

		// a regular user still gets only their own pages
		const user = await seedUserWithSession();
		const mine = await seedPage("community", user.user.id);
		const theirs = await makeAPIRequest("/v1/studio/pages", { authToken: user.token });
		expect(theirs.map((page: any) => page.id)).toEqual([mine.id]);
	});
});

describe("Cosmetic preview camera", () => {
	test("the preview camera round-trips through the studio", async () => {
		const user = await seedUserWithSession();
		const page = await seedPage("community", user.user.id);

		const created = await makeAPIRequest(`/v1/studio/pages/${page.id}/products`, {
			method: "POST",
			authToken: user.token,
			body: {
				type: "cosmetic",
				name: "Hat",
				preview_camera: { azimuth: 0.5, polar: 1.2, zoom: 1.1 },
			},
			expectedBodySchema: StudioProductsModel.Create.Response,
		});
		expect(created.preview_camera).toEqual({ azimuth: 0.5, polar: 1.2, zoom: 1.1 });

		const updated = await makeAPIRequest(`/v1/studio/pages/${page.id}/products/${created.id}`, {
			method: "PUT",
			authToken: user.token,
			body: {
				preview_camera: { azimuth: -2, polar: 0.9, zoom: 1.4, skin_opacity: 0.25, target_y: 10 },
			},
			expectedBodySchema: StudioProductsModel.Update.Response,
		});
		expect(updated.preview_camera).toEqual({
			azimuth: -2,
			polar: 0.9,
			zoom: 1.4,
			skin_opacity: 0.25,
			target_y: 10,
		});
		expect(updated.status).toBe("draft");

		// the camera is not reviewed content: a live community item stays live
		const { product: live } = await seedProduct(page.id, "cosmetic");
		const liveUpdated = await makeAPIRequest(`/v1/studio/pages/${page.id}/products/${live.id}`, {
			method: "PUT",
			authToken: user.token,
			body: { preview_camera: { azimuth: 1, polar: 1, zoom: 1 } },
		});
		expect(liveUpdated.status).toBe("published");

		await makeAPIRequest(
			`/v1/studio/pages/${page.id}/products/${created.id}`,
			{
				method: "PUT",
				authToken: user.token,
				body: { preview_camera: { azimuth: 0, polar: 5, zoom: 1 } },
			},
			400,
		);
	});
});
