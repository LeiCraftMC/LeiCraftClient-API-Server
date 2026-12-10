import { and, desc, eq, type SQL } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuthHandler } from "../../../../../utils/authHandler";
import { CatalogQueries, CatalogViews } from "../../../../../utils/catalogViews";
import { CatalogRanking } from "../../../../../utils/ranking";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { CatalogSettings } from "../../../../../utils/shared-models/catalogData";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AccountFollowsModel } from "./model";

// Follow / unfollow toggles per user — keeps scripts from churning the counters.
const toggleLimiter = new RateLimiter(60, 60 * 1000);

export const router = new Hono().basePath("/follows");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List followed pages",
		description: "Public partner and community pages the user follows, most recently followed first.",
		tags: [DOCS_TAGS.ACCOUNT_FOLLOWS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Followed pages retrieved successfully",
				AccountFollowsModel.GetAll.Response,
			),
		),
	}),

	zValidator("query", AccountFollowsModel.GetAll.Query),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const query = c.req.valid("query") as AccountFollowsModel.GetAll.Query;

		const rows = await DB.instance()
			.select({ page: DB.Tables.pages, followed_at: DB.Tables.pageFollows.created_at })
			.from(DB.Tables.pageFollows)
			.innerJoin(DB.Tables.pages, eq(DB.Tables.pages.id, DB.Tables.pageFollows.page_id))
			.where(and(eq(DB.Tables.pageFollows.user_id, authContext.user_id), CatalogQueries.publicPage()))
			.orderBy(desc(DB.Tables.pageFollows.created_at), desc(DB.Tables.pages.id))
			.limit(query.limit)
			.offset(query.offset)
			.all();

		return APIResponse.success(
			c,
			"Followed pages retrieved successfully",
			rows.map((row) => ({
				page: CatalogViews.page(row.page),
				followed_at: row.followed_at,
			})) satisfies AccountFollowsModel.GetAll.Response,
		);
	},
);

router.get(
	"/ids",

	APIRouteSpec.authenticated({
		summary: "List followed page ids",
		description: "Ids of every page the user follows — to show the follow state on page headers.",
		tags: [DOCS_TAGS.ACCOUNT_FOLLOWS],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success(
				"Followed page ids retrieved successfully",
				AccountFollowsModel.GetIDs.Response,
			),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const rows = await DB.instance()
			.select({ id: DB.Tables.pageFollows.page_id })
			.from(DB.Tables.pageFollows)
			.where(eq(DB.Tables.pageFollows.user_id, authContext.user_id))
			.all();

		return APIResponse.success(
			c,
			"Followed page ids retrieved successfully",
			rows.map((row) => row.id) satisfies AccountFollowsModel.GetIDs.Response,
		);
	},
);

router.get(
	"/feed",

	APIRouteSpec.authenticated({
		summary: "Following feed",
		description: "Listed items of the pages the user follows, newest first.",
		tags: [DOCS_TAGS.ACCOUNT_FOLLOWS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Feed retrieved successfully", AccountFollowsModel.GetFeed.Response),
		),
	}),

	zValidator("query", AccountFollowsModel.GetFeed.Query),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const query = c.req.valid("query") as AccountFollowsModel.GetFeed.Query;

		const conditions: Array<SQL | undefined> = [
			eq(DB.Tables.pageFollows.user_id, authContext.user_id),
			CatalogQueries.listedPublicProduct(),
		];
		if (query.type) {
			conditions.push(eq(DB.Tables.products.type, query.type));
		}

		const rows = await DB.instance()
			.select({ product: DB.Tables.products, page: DB.Tables.pages })
			.from(DB.Tables.pageFollows)
			.innerJoin(DB.Tables.products, eq(DB.Tables.products.page_id, DB.Tables.pageFollows.page_id))
			.innerJoin(DB.Tables.pages, eq(DB.Tables.pages.id, DB.Tables.products.page_id))
			.where(and(...conditions))
			.orderBy(desc(DB.Tables.products.published_at), desc(DB.Tables.products.id))
			.limit(query.limit)
			.offset(query.offset)
			.all();

		const products = await CatalogViews.products(rows.map((row) => row.product));

		return APIResponse.success(
			c,
			"Feed retrieved successfully",
			rows.map((row, index) => ({
				product: products[index] as (typeof products)[number],
				page: CatalogViews.pageRef(row.page),
			})) satisfies AccountFollowsModel.GetFeed.Response,
		);
	},
);

router.put(
	"/:pageId",

	APIRouteSpec.authenticated({
		summary: "Follow a page",
		description:
			"Follow a public partner or community page: its new items show up in the following feed and rank higher in your recommendations. Following twice changes nothing.",
		tags: [DOCS_TAGS.ACCOUNT_FOLLOWS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Page followed", AccountFollowsModel.Toggle.Response),
			APIResponseSpec.notFound("Page not found"),
			APIResponseSpec.conflict("The official page can't be followed"),
			APIResponseSpec.tooManyRequests("Too many follows. Try again later."),
		),
	}),

	zValidator("param", AccountFollowsModel.PageId.Params),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const { pageId } = c.req.valid("param");

		const limit = toggleLimiter.hit(String(authContext.user_id));
		if (!limit.allowed) {
			c.header("Retry-After", limit.retryAfterSeconds.toString());
			return APIResponse.tooManyRequests(c, "Too many follows. Try again later.");
		}

		const page = await DB.instance()
			.select()
			.from(DB.Tables.pages)
			.where(and(eq(DB.Tables.pages.id, pageId), CatalogQueries.publicPage()))
			.get();
		if (!page) {
			return APIResponse.notFound(c, "Page not found");
		}
		if (!CatalogSettings.isFollowable(page.category)) {
			return APIResponse.conflict(c, "The official page can't be followed");
		}

		const inserted = await DB.instance()
			.insert(DB.Tables.pageFollows)
			.values({ user_id: authContext.user_id, page_id: pageId })
			.onConflictDoNothing()
			.returning({ page_id: DB.Tables.pageFollows.page_id })
			.get();

		const followerCount = inserted
			? await CatalogRanking.adjustFollowerCount(pageId, 1)
			: page.follower_count;

		return APIResponse.success(c, "Page followed", {
			page_id: pageId,
			following: true,
			follower_count: followerCount,
		} satisfies AccountFollowsModel.Toggle.Response);
	},
);

router.delete(
	"/:pageId",

	APIRouteSpec.authenticated({
		summary: "Unfollow a page",
		description:
			"Works for pages that are no longer public, too, and for unknown ids (nothing to remove). `follower_count` is null unless the page is public, so this reveals nothing about hidden pages.",
		tags: [DOCS_TAGS.ACCOUNT_FOLLOWS],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Page unfollowed", AccountFollowsModel.Toggle.Response),
			APIResponseSpec.tooManyRequests("Too many follows. Try again later."),
		),
	}),

	zValidator("param", AccountFollowsModel.PageId.Params),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const { pageId } = c.req.valid("param");

		const limit = toggleLimiter.hit(String(authContext.user_id));
		if (!limit.allowed) {
			c.header("Retry-After", limit.retryAfterSeconds.toString());
			return APIResponse.tooManyRequests(c, "Too many follows. Try again later.");
		}

		const deleted = await DB.instance()
			.delete(DB.Tables.pageFollows)
			.where(
				and(
					eq(DB.Tables.pageFollows.user_id, authContext.user_id),
					eq(DB.Tables.pageFollows.page_id, pageId),
				),
			)
			.returning({ page_id: DB.Tables.pageFollows.page_id })
			.get();
		if (deleted) {
			await CatalogRanking.adjustFollowerCount(pageId, -1);
		}

		// the count only for public pages: no probing for hidden ones
		const page = await DB.instance()
			.select({ follower_count: DB.Tables.pages.follower_count })
			.from(DB.Tables.pages)
			.where(and(eq(DB.Tables.pages.id, pageId), CatalogQueries.publicPage()))
			.get();

		return APIResponse.success(c, "Page unfollowed", {
			page_id: pageId,
			following: false,
			follower_count: page?.follower_count ?? null,
		} satisfies AccountFollowsModel.Toggle.Response);
	},
);
