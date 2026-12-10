import { and, desc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { DB } from "../../../../../../db";
import { APIResponse } from "../../../../../utils/api-res";
import { AuthHandler } from "../../../../../utils/authHandler";
import { CatalogQueries, CatalogViews } from "../../../../../utils/catalogViews";
import { CatalogRanking } from "../../../../../utils/ranking";
import { RateLimiter } from "../../../../../utils/rateLimiter";
import { APIResponseSpec, APIRouteSpec } from "../../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../../docs";
import { AccountLikesModel } from "./model";

// Like / unlike toggles per user — keeps scripts from churning the counters.
const toggleLimiter = new RateLimiter(60, 60 * 1000);

export const router = new Hono().basePath("/likes");

router.get(
	"/",

	APIRouteSpec.authenticated({
		summary: "List liked products",
		description: "Public products the user liked, most recently liked first.",
		tags: [DOCS_TAGS.ACCOUNT_LIKES],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Liked products retrieved successfully",
				AccountLikesModel.GetAll.Response,
			),
		),
	}),

	zValidator("query", AccountLikesModel.GetAll.Query),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const query = c.req.valid("query") as AccountLikesModel.GetAll.Query;

		const rows = await DB.instance()
			.select({
				product: DB.Tables.products,
				page: DB.Tables.pages,
				liked_at: DB.Tables.productLikes.created_at,
			})
			.from(DB.Tables.productLikes)
			.innerJoin(DB.Tables.products, eq(DB.Tables.products.id, DB.Tables.productLikes.product_id))
			.innerJoin(DB.Tables.pages, eq(DB.Tables.pages.id, DB.Tables.products.page_id))
			.where(
				and(eq(DB.Tables.productLikes.user_id, authContext.user_id), CatalogQueries.publicProduct()),
			)
			.orderBy(desc(DB.Tables.productLikes.created_at), desc(DB.Tables.products.id))
			.limit(query.limit)
			.offset(query.offset)
			.all();

		const products = await CatalogViews.products(rows.map((row) => row.product));

		return APIResponse.success(
			c,
			"Liked products retrieved successfully",
			rows.map((row, index) => ({
				product: products[index] as (typeof products)[number],
				page: CatalogViews.pageRef(row.page),
				liked_at: row.liked_at,
			})) satisfies AccountLikesModel.GetAll.Response,
		);
	},
);

router.get(
	"/ids",

	APIRouteSpec.authenticated({
		summary: "List liked product ids",
		description: "Ids of every product the user liked — to show filled hearts on product tiles.",
		tags: [DOCS_TAGS.ACCOUNT_LIKES],

		responses: APIResponseSpec.describeBasic(
			APIResponseSpec.success(
				"Liked product ids retrieved successfully",
				AccountLikesModel.GetIDs.Response,
			),
		),
	}),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);

		const rows = await DB.instance()
			.select({ id: DB.Tables.productLikes.product_id })
			.from(DB.Tables.productLikes)
			.where(eq(DB.Tables.productLikes.user_id, authContext.user_id))
			.all();

		return APIResponse.success(
			c,
			"Liked product ids retrieved successfully",
			rows.map((row) => row.id) satisfies AccountLikesModel.GetIDs.Response,
		);
	},
);

router.put(
	"/:productId",

	APIRouteSpec.authenticated({
		summary: "Like a product",
		description: "Like a public cape or cosmetic. Liking twice changes nothing.",
		tags: [DOCS_TAGS.ACCOUNT_LIKES],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Product liked", AccountLikesModel.Toggle.Response),
			APIResponseSpec.notFound("Product not found"),
			APIResponseSpec.tooManyRequests("Too many likes. Try again later."),
		),
	}),

	zValidator("param", AccountLikesModel.ProductId.Params),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const { productId } = c.req.valid("param");

		const limit = toggleLimiter.hit(String(authContext.user_id));
		if (!limit.allowed) {
			c.header("Retry-After", limit.retryAfterSeconds.toString());
			return APIResponse.tooManyRequests(c, "Too many likes. Try again later.");
		}

		const product = await DB.instance()
			.select({ like_count: DB.Tables.products.like_count })
			.from(DB.Tables.products)
			.innerJoin(DB.Tables.pages, eq(DB.Tables.pages.id, DB.Tables.products.page_id))
			.where(and(eq(DB.Tables.products.id, productId), CatalogQueries.publicProduct()))
			.get();
		if (!product) {
			return APIResponse.notFound(c, "Product not found");
		}

		const inserted = await DB.instance()
			.insert(DB.Tables.productLikes)
			.values({ user_id: authContext.user_id, product_id: productId })
			.onConflictDoNothing()
			.returning({ product_id: DB.Tables.productLikes.product_id })
			.get();

		const likeCount = inserted
			? await CatalogRanking.adjustLikeCount(productId, 1)
			: product.like_count;

		return APIResponse.success(c, "Product liked", {
			product_id: productId,
			liked: true,
			like_count: likeCount,
		} satisfies AccountLikesModel.Toggle.Response);
	},
);

router.delete(
	"/:productId",

	APIRouteSpec.authenticated({
		summary: "Remove a like",
		description:
			"Works for products that are no longer public, too, and for unknown ids (nothing to remove). `like_count` is null unless the product is public, so this reveals nothing about hidden products.",
		tags: [DOCS_TAGS.ACCOUNT_LIKES],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Like removed", AccountLikesModel.Toggle.Response),
			APIResponseSpec.tooManyRequests("Too many likes. Try again later."),
		),
	}),

	zValidator("param", AccountLikesModel.ProductId.Params),

	async (c) => {
		const authContext = AuthHandler.AuthContext.getAsSession(c);
		const { productId } = c.req.valid("param");

		const limit = toggleLimiter.hit(String(authContext.user_id));
		if (!limit.allowed) {
			c.header("Retry-After", limit.retryAfterSeconds.toString());
			return APIResponse.tooManyRequests(c, "Too many likes. Try again later.");
		}

		const deleted = await DB.instance()
			.delete(DB.Tables.productLikes)
			.where(
				and(
					eq(DB.Tables.productLikes.user_id, authContext.user_id),
					eq(DB.Tables.productLikes.product_id, productId),
				),
			)
			.returning({ product_id: DB.Tables.productLikes.product_id })
			.get();
		if (deleted) {
			await CatalogRanking.adjustLikeCount(productId, -1);
		}

		// the count only for public products: no probing for hidden ones
		const product = await DB.instance()
			.select({ like_count: DB.Tables.products.like_count })
			.from(DB.Tables.products)
			.innerJoin(DB.Tables.pages, eq(DB.Tables.pages.id, DB.Tables.products.page_id))
			.where(and(eq(DB.Tables.products.id, productId), CatalogQueries.publicProduct()))
			.get();

		return APIResponse.success(c, "Like removed", {
			product_id: productId,
			liked: false,
			like_count: product?.like_count ?? null,
		} satisfies AccountLikesModel.Toggle.Response);
	},
);
