import { z } from "zod";
import { CatalogSettings } from "../../../../../utils/shared-models/catalogData";
import { SharedViews } from "../../../../../utils/shared-models/views";

const Pagination = {
	limit: z.coerce.number().int().min(1).max(100).default(48),
	offset: z.coerce.number().int().min(0).default(0),
};

export namespace AccountFollowsModel.GetAll {
	export const Query = z.object(Pagination);
	export type Query = z.infer<typeof Query>;

	export const Response = z.array(
		z.object({
			page: SharedViews.Page,
			followed_at: z.number().int(),
		}),
	);
	export type Response = z.infer<typeof Response>;
}

export namespace AccountFollowsModel.GetIDs {
	export const Response = z
		.array(z.number().int())
		.describe("Ids of every page the user follows (also ones that are no longer public)");
	export type Response = z.infer<typeof Response>;
}

export namespace AccountFollowsModel.GetFeed {
	export const Query = z.object({
		type: CatalogSettings.ProductType.optional(),
		...Pagination,
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.array(
		z.object({
			product: SharedViews.Product,
			page: SharedViews.PageRef,
		}),
	);
	export type Response = z.infer<typeof Response>;
}

export namespace AccountFollowsModel.PageId {
	export const Params = z.object({
		pageId: z.coerce.number().int().positive(),
	});
	export type Params = z.infer<typeof Params>;
}

export namespace AccountFollowsModel.Toggle {
	export const Response = z.object({
		page_id: z.number().int(),
		following: z.boolean(),
		follower_count: z
			.number()
			.int()
			.nullable()
			.describe("Followers of the page now; null when it isn't public"),
	});
	export type Response = z.infer<typeof Response>;
}
