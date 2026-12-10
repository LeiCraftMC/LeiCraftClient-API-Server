import { z } from "zod";
import { SharedViews } from "../../../../../utils/shared-models/views";

export namespace AccountLikesModel.GetAll {
	export const Query = z.object({
		limit: z.coerce.number().int().min(1).max(100).default(48),
		offset: z.coerce.number().int().min(0).default(0),
	});
	export type Query = z.infer<typeof Query>;

	export const Response = z.array(
		z.object({
			product: SharedViews.Product,
			page: SharedViews.PageRef,
			liked_at: z.number().int(),
		}),
	);
	export type Response = z.infer<typeof Response>;
}

export namespace AccountLikesModel.GetIDs {
	export const Response = z
		.array(z.number().int())
		.describe("Ids of every product the user liked (also ones that are no longer public)");
	export type Response = z.infer<typeof Response>;
}

export namespace AccountLikesModel.ProductId {
	export const Params = z.object({
		productId: z.coerce.number().int().positive(),
	});
	export type Params = z.infer<typeof Params>;
}

export namespace AccountLikesModel.Toggle {
	export const Response = z.object({
		product_id: z.number().int(),
		liked: z.boolean(),
		like_count: z
			.number()
			.int()
			.nullable()
			.describe("Likes of the product now; null when it isn't public"),
	});
	export type Response = z.infer<typeof Response>;
}
