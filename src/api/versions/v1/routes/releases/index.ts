import { type Context, Hono } from "hono";
import { validator as zValidator } from "hono-openapi";
import { APIResponse } from "../../../../utils/api-res";
import { ReleaseHandler } from "../../../../utils/releases";
import { ReleaseSettings } from "../../../../utils/shared-models/releaseData";
import { APIResponseSpec, APIRouteSpec } from "../../../../utils/specHelpers";
import { DOCS_TAGS } from "../../docs";
import { ReleasesModel } from "./model";

export const router = new Hono().basePath("/releases");

/**
 * The Minecraft version to filter by: the query's, or for mod builds that predate the
 * parameter (all made for 26.3) theirs, so they are never offered a jar they can't load.
 */
function minecraftVersionFilter(c: Context, requested: string | undefined) {
	// the answer depends on the User-Agent: caches must not hand one client's list to another
	c.header("Vary", "User-Agent");
	if (requested !== undefined) return requested;
	return ReleaseSettings.isLegacyClientUserAgent(c.req.header("User-Agent"))
		? ReleaseSettings.LEGACY_CLIENT_MINECRAFT_VERSION
		: undefined;
}

router.get(
	"/",

	APIRouteSpec.unauthenticated({
		summary: "List releases",
		description:
			"Finished releases of the LeiCraftClient mod, newest first: changelog (markdown), the direct jar download, the Modrinth page and the Minecraft version the jar is for — what the download page and the mod's update check consume. With `minecraft_version` only releases for that version (the mod sends its own). Mod builds from before this parameter (User-Agent `LeiCraftClient/<version>` without a Minecraft part) get the releases for Minecraft 26.3, the version they were all made for.",
		tags: [DOCS_TAGS.RELEASES],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Releases retrieved successfully", ReleasesModel.GetAll.Response),
		),
	}),

	zValidator("query", ReleasesModel.GetAll.Query),

	async (c) => {
		const { order, limit, offset, minecraft_version } = c.req.valid("query");

		const rows = ReleaseHandler.listPublished(
			order,
			limit,
			offset,
			minecraftVersionFilter(c, minecraft_version),
		);
		return APIResponse.success(
			c,
			"Releases retrieved successfully",
			rows.map((row) => ReleaseHandler.publicView(row.release)),
		);
	},
);

router.get(
	"/latest",

	APIRouteSpec.unauthenticated({
		summary: "Get the latest release",
		description:
			"The most recently published release, for download pages and update banners — optionally the latest for one Minecraft version.",
		tags: [DOCS_TAGS.RELEASES],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success(
				"Latest release retrieved successfully",
				ReleasesModel.GetLatest.Response,
			),
			APIResponseSpec.notFound("No release published yet"),
		),
	}),

	zValidator("query", ReleasesModel.GetLatest.Query),

	async (c) => {
		const { minecraft_version } = c.req.valid("query");
		const [latest] = ReleaseHandler.listPublished(
			"newest",
			1,
			0,
			minecraftVersionFilter(c, minecraft_version),
		);
		if (!latest) {
			return APIResponse.notFound(c, "No release published yet");
		}

		return APIResponse.success(
			c,
			"Latest release retrieved successfully",
			ReleaseHandler.publicView(latest.release),
		);
	},
);

router.get(
	"/:version",

	APIRouteSpec.unauthenticated({
		summary: "Get release",
		description: "One finished release by mod version (without the leading v of the GitLab tag).",
		tags: [DOCS_TAGS.RELEASES],

		responses: APIResponseSpec.describeWithWrongInputs(
			APIResponseSpec.success("Release retrieved successfully", ReleasesModel.GetByVersion.Response),
			APIResponseSpec.notFound("Release not found"),
		),
	}),

	zValidator("param", ReleasesModel.GetByVersion.Params),

	async (c) => {
		const { version } = c.req.valid("param");

		const release = ReleaseHandler.getPublished(version);
		if (!release) {
			return APIResponse.notFound(c, "Release not found");
		}

		return APIResponse.success(
			c,
			"Release retrieved successfully",
			ReleaseHandler.publicView(release),
		);
	},
);
