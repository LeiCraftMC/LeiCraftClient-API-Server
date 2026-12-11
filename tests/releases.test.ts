import { beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { ModrinthAPI } from "../src/api/utils/modrinth";
import { ReleaseHandler } from "../src/api/utils/releases";
import { DB } from "../src/db";
import { makeAPIRequest } from "./helpers/api";
import { FakeGitLab, FakeModrinth } from "./helpers/fakes";
import { seedUserWithSession } from "./helpers/seed";

/** Publishes a release through the admin route and waits for the sync it kicked. */
async function publish(body: Record<string, any>, token: string) {
	const created = await makeAPIRequest("/v1/admin/releases", {
		method: "POST",
		authToken: token,
		body,
	});
	await ReleaseHandler.syncPending();
	return created;
}

/** Attaches the jar to the GitLab release, playing the tag pipeline finishing its build. */
function finishBuild(version: string) {
	FakeGitLab.setRelease(`v${version}`, { jarURL: FakeGitLab.jarURL(version) });
}

describe("Releases", () => {
	let admin: Awaited<ReturnType<typeof seedUserWithSession>>;
	let moderator: Awaited<ReturnType<typeof seedUserWithSession>>;
	let user: Awaited<ReturnType<typeof seedUserWithSession>>;

	beforeAll(async () => {
		admin = await seedUserWithSession("admin");
		moderator = await seedUserWithSession("moderator");
		user = await seedUserWithSession("user");
	});

	beforeEach(() => {
		FakeGitLab.reset();
		FakeModrinth.reset();
	});

	test("nothing is public before a release is published", async () => {
		const releases = await makeAPIRequest("/v1/releases", {}, 200);
		expect(releases).toEqual([]);

		await makeAPIRequest("/v1/releases/latest", {}, 404);
		await makeAPIRequest("/v1/releases/2.0.0", {}, 404);
	});

	test("the admin release routes are for admins only", async () => {
		await makeAPIRequest("/v1/admin/releases", {}, 401);
		await makeAPIRequest("/v1/admin/releases", { authToken: user.token }, 403);
		await makeAPIRequest("/v1/admin/releases", { authToken: moderator.token }, 403);
		await makeAPIRequest("/v1/admin/releases", { authToken: admin.token }, 200);
	});

	test("publishing triggers the GitLab release and waits for its build", async () => {
		const changelog = "## Big release\n- New cosmetics";

		const created = await makeAPIRequest("/v1/admin/releases", {
			method: "POST",
			authToken: admin.token,
			body: { mode: "gitlab_new", version: "3.0.0", changelog },
		});
		expect(created.version).toBe("3.0.0");
		expect(created.status).toBe("pending");
		expect(created.channel).toBe("stable");
		expect(created.modrinth_state).toBe("pending"); // auto_modrinth is on by default
		expect(created.created_by?.id).toBe(admin.user.id);

		// the API created the GitLab release, which is what pushes the tag that starts the build
		expect(FakeGitLab.created).toEqual([
			{ tag: "v3.0.0", ref: "main", name: "LeiCraftClient v3.0.0", description: changelog },
		]);

		// not public while the build runs
		expect(await makeAPIRequest("/v1/releases", {}, 200)).toEqual([]);

		// the dashboard links the running pipeline
		await ReleaseHandler.syncPending();
		const building = await makeAPIRequest("/v1/admin/releases/3.0.0", { authToken: admin.token });
		expect(building).toMatchObject({
			status: "pending",
			pipeline_url: "https://gitlab.test/pipeline/v3.0.0",
		});

		// the pipeline finished and attached the jar
		finishBuild("3.0.0");
		await ReleaseHandler.syncPending();

		const releases = await makeAPIRequest("/v1/releases", {}, 200);
		expect(releases).toHaveLength(1);
		expect(releases[0]).toMatchObject({
			version: "3.0.0",
			title: "LeiCraftClient v3.0.0",
			changelog,
			channel: "stable",
			download_url: FakeGitLab.jarURL("3.0.0"),
			page_url: "http://localhost:12332/download#v3.0.0",
			modrinth_url: "https://modrinth.com/mod/leicraftclient/version/modrinth-3.0.0",
		});

		const latest = await makeAPIRequest("/v1/releases/latest", {}, 200);
		expect(latest.version).toBe("3.0.0");
		expect(await makeAPIRequest("/v1/releases/3.0.0", {}, 200)).toMatchObject({
			version: "3.0.0",
		});

		// auto-published to Modrinth, with the Minecraft version of the tag's gradle.properties
		expect(FakeModrinth.published).toHaveLength(1);
		expect(FakeModrinth.published[0]).toMatchObject({
			version_number: "3.0.0",
			version_type: "release",
			changelog,
			game_versions: ["26.3"],
			file_parts: ["file"],
			primary_file: "file",
			filename: "leicraftclient-3.0.0.jar",
		});
		// Modrinth asks for a User-Agent that names the app
		expect(FakeModrinth.published[0]?.user_agent).toBe(ModrinthAPI.USER_AGENT);

		const managed = await makeAPIRequest("/v1/admin/releases/3.0.0", { authToken: admin.token }, 200);
		expect(managed).toMatchObject({
			status: "published",
			modrinth_state: "published",
			download_url: FakeGitLab.jarURL("3.0.0"),
		});
	});

	test("releases carry their Minecraft version, and the update check only sees its own", async () => {
		FakeGitLab.minecraftVersions.set("v9.4.0", "26.4");
		await publish({ mode: "gitlab_new", version: "9.4.0", changelog: "for 26.4" }, admin.token);
		finishBuild("9.4.0");
		await ReleaseHandler.syncPending();

		const release = await makeAPIRequest("/v1/releases/9.4.0", {}, 200);
		expect(release.minecraft_version).toBe("26.4");
		// Modrinth gets the same version
		expect(FakeModrinth.published.at(-1)?.game_versions).toEqual(["26.4"]);

		const forNew = await makeAPIRequest("/v1/releases?minecraft_version=26.4", {}, 200);
		expect(forNew.map((r: any) => r.version)).toContain("9.4.0");
		const forOld = await makeAPIRequest("/v1/releases?minecraft_version=26.3", {}, 200);
		expect(forOld.map((r: any) => r.version)).not.toContain("9.4.0");
		const latestNew = await makeAPIRequest("/v1/releases/latest?minecraft_version=26.4", {}, 200);
		expect(latestNew.version).toBe("9.4.0");

		// mod builds from before the parameter (all for 26.3) never see the 26.4 jar…
		const legacy = await makeAPIRequest(
			"/v1/releases?order=newest&limit=20",
			{ additionalOptions: { headers: { "User-Agent": "LeiCraftClient/2.1.1" } } },
			200,
		);
		expect(legacy.length).toBeGreaterThan(0);
		expect(legacy.map((r: any) => r.version)).not.toContain("9.4.0");
		expect(legacy.every((r: any) => r.minecraft_version === "26.3")).toBe(true);

		// …while new builds and the website, which aren't a legacy client, get everything
		const current = await makeAPIRequest(
			"/v1/releases?limit=20",
			{ additionalOptions: { headers: { "User-Agent": "LeiCraftClient/2.2.0 (Minecraft 26.4)" } } },
			200,
		);
		expect(current.map((r: any) => r.version)).toContain("9.4.0");

		await makeAPIRequest("/v1/releases?minecraft_version=not%20a%20version", {}, 400);
	});

	test("a release whose Minecraft version can't be read is retried or set by hand", async () => {
		FakeGitLab.unreadableGradleProperties.add("v9.5.0");
		await publish(
			{ mode: "gitlab_new", version: "9.5.0", changelog: "unreadable", auto_modrinth: false },
			admin.token,
		);
		finishBuild("9.5.0");
		await ReleaseHandler.syncPending();

		// published, but without a version the update check of new builds skips it
		const stuck = await makeAPIRequest("/v1/admin/releases/9.5.0", { authToken: admin.token }, 200);
		expect(stuck).toMatchObject({ status: "published", minecraft_version: null });
		const forNew = await makeAPIRequest("/v1/releases?minecraft_version=26.3", {}, 200);
		expect(forNew.map((r: any) => r.version)).not.toContain("9.5.0");

		// retry reads it again right away (and fails while it still can't be read)
		await makeAPIRequest(
			"/v1/admin/releases/9.5.0/retry",
			{ method: "POST", authToken: admin.token },
			503,
		);

		FakeGitLab.unreadableGradleProperties.delete("v9.5.0");
		const retried = await makeAPIRequest(
			"/v1/admin/releases/9.5.0/retry",
			{ method: "POST", authToken: admin.token },
			202,
		);
		expect(retried.minecraft_version).toBe("26.3");

		// or an admin sets it
		const edited = await makeAPIRequest(
			"/v1/admin/releases/9.5.0",
			{ method: "PUT", authToken: admin.token, body: { minecraft_version: "26.4" } },
			200,
		);
		expect(edited.minecraft_version).toBe("26.4");
		const forNewer = await makeAPIRequest("/v1/releases?minecraft_version=26.4", {}, 200);
		expect(forNewer.map((r: any) => r.version)).toContain("9.5.0");
		await makeAPIRequest(
			"/v1/admin/releases/9.5.0",
			{ method: "PUT", authToken: admin.token, body: { minecraft_version: "not a version" } },
			400,
		);
	});

	test("rejects versions that already have a release, here or on GitLab", async () => {
		await publish({ mode: "gitlab_new", version: "3.0.1", changelog: "one" }, admin.token);

		await makeAPIRequest(
			"/v1/admin/releases",
			{
				method: "POST",
				authToken: admin.token,
				body: { mode: "gitlab_new", version: "3.0.1", changelog: "two" },
			},
			409,
		);

		// a release GitLab already has is a conflict too — import it instead of re-triggering it
		FakeGitLab.setRelease("v3.0.2");
		await makeAPIRequest(
			"/v1/admin/releases",
			{
				method: "POST",
				authToken: admin.token,
				body: { mode: "gitlab_new", version: "3.0.2", changelog: "by hand" },
			},
			409,
		);
	});

	test("rejects versions and tags that cannot name a release", async () => {
		await makeAPIRequest(
			"/v1/admin/releases",
			{
				method: "POST",
				authToken: admin.token,
				body: { mode: "gitlab_new", version: "2", changelog: "x" },
			},
			400,
		);
		await makeAPIRequest(
			"/v1/admin/releases",
			{
				method: "POST",
				authToken: admin.token,
				body: { mode: "gitlab_existing", tag: "vnightly" },
			},
			400,
		);
		await makeAPIRequest(
			"/v1/admin/releases",
			{
				method: "POST",
				authToken: admin.token,
				body: { mode: "gitlab_existing", tag: "v9.9.9" }, // nothing to import there
			},
			404,
		);
	});

	test("imports an existing GitLab release with its notes, jar and pre-release channel", async () => {
		FakeGitLab.setRelease("v2.0.0-pre.5", {
			name: "Pre Release v2.0.0-pre.5",
			description: "pre-release notes",
			jarURL: FakeGitLab.jarURL("2.0.0-pre.5"),
		});

		const imported = await publish({ mode: "gitlab_existing", tag: "v2.0.0-pre.5" }, admin.token);
		expect(imported).toMatchObject({
			version: "2.0.0-pre.5",
			title: "Pre Release v2.0.0-pre.5",
			changelog: "pre-release notes",
			channel: "pre-release",
			// the jar was already attached, so the import finished without waiting for a build
			status: "published",
		});

		// the auto-publish ran through the sync the import kicked
		const managed = await makeAPIRequest("/v1/admin/releases/2.0.0-pre.5", {
			authToken: admin.token,
		});
		expect(managed.modrinth_state).toBe("published");

		// pre-releases are published to Modrinth as beta
		expect(FakeModrinth.published[0]).toMatchObject({
			version_number: "2.0.0-pre.5",
			version_type: "beta",
		});
	});

	test("imports an existing GitLab release whose build is still running", async () => {
		FakeGitLab.setRelease("v2.1.0-pre.1", { description: "still building" });

		const imported = await publish({ mode: "gitlab_existing", tag: "v2.1.0-pre.1" }, admin.token);
		expect(imported.status).toBe("pending");

		finishBuild("2.1.0-pre.1");
		await ReleaseHandler.syncPending();
		expect(await makeAPIRequest("/v1/releases/2.1.0-pre.1", {}, 200)).toMatchObject({
			version: "2.1.0-pre.1",
		});
	});

	test("auto_modrinth: false skips Modrinth entirely", async () => {
		const created = await publish(
			{ mode: "gitlab_new", version: "3.3.0", changelog: "no modrinth", auto_modrinth: false },
			admin.token,
		);
		finishBuild("3.3.0");
		await ReleaseHandler.syncPending();

		const managed = await makeAPIRequest("/v1/admin/releases/3.3.0", { authToken: admin.token }, 200);
		expect(managed).toMatchObject({ status: "published", modrinth_state: "skipped" });
		expect(FakeModrinth.published).toHaveLength(0);
		expect(created.modrinth_state).toBe("skipped");
	});

	test("a failed build is visible with its pipeline and can be retried", async () => {
		await publish({ mode: "gitlab_new", version: "3.1.0", changelog: "tries to build" }, admin.token);

		FakeGitLab.setRelease("v3.1.0", {
			pipeline: { status: "failed", web_url: "https://gitlab.test/fabric/pipelines/9" },
		});
		await ReleaseHandler.syncPending();

		const failed = await makeAPIRequest("/v1/admin/releases/3.1.0", { authToken: admin.token }, 200);
		expect(failed).toMatchObject({
			status: "failed",
			error_message: "The build pipeline failed",
			pipeline_url: "https://gitlab.test/fabric/pipelines/9",
		});

		// the pipeline was retried on GitLab and finished this time
		FakeGitLab.setRelease("v3.1.0", {
			jarURL: FakeGitLab.jarURL("3.1.0"),
			pipeline: { status: "success", web_url: "https://gitlab.test/fabric/pipelines/10" },
		});
		await makeAPIRequest(
			"/v1/admin/releases/3.1.0/retry",
			{ method: "POST", authToken: admin.token },
			202,
		);
		await ReleaseHandler.syncPending();

		expect(await makeAPIRequest("/v1/releases/3.1.0", {}, 200)).toMatchObject({
			version: "3.1.0",
		});
	});

	test("a failed Modrinth publish can be retried on its own", async () => {
		FakeModrinth.failNext = "yes";
		await publish({ mode: "gitlab_new", version: "3.2.0", changelog: "modrinth fails" }, admin.token);
		finishBuild("3.2.0");
		await ReleaseHandler.syncPending();

		// the release itself is out — a Modrinth failure never blocks the download
		const after = await makeAPIRequest("/v1/admin/releases/3.2.0", { authToken: admin.token }, 200);
		expect(after).toMatchObject({ status: "published", modrinth_state: "failed" });
		expect(after.modrinth_error).toBe("Simulated Modrinth failure");

		await makeAPIRequest(
			"/v1/admin/releases/3.2.0/retry",
			{ method: "POST", authToken: admin.token },
			202,
		);
		await ReleaseHandler.syncPending();

		const done = await makeAPIRequest("/v1/admin/releases/3.2.0", { authToken: admin.token }, 200);
		expect(done.modrinth_state).toBe("published");
		expect(FakeModrinth.published).toHaveLength(1);
	});

	test("a Modrinth upload whose response got lost resolves to the uploaded version", async () => {
		FakeModrinth.dropNextResponse = true;
		await publish({ mode: "gitlab_new", version: "3.7.0", changelog: "flaky network" }, admin.token);
		finishBuild("3.7.0");
		await ReleaseHandler.syncPending();

		// the jar landed on Modrinth, but the API never heard back: still pending for the next sync
		const waiting = await makeAPIRequest("/v1/admin/releases/3.7.0", { authToken: admin.token }, 200);
		expect(waiting).toMatchObject({ status: "published", modrinth_state: "pending" });
		expect(FakeModrinth.published).toHaveLength(1);

		// the next upload is refused as a duplicate and resolves to the version already there
		await ReleaseHandler.syncPending();
		const done = await makeAPIRequest("/v1/admin/releases/3.7.0", { authToken: admin.token }, 200);
		expect(done).toMatchObject({
			modrinth_state: "published",
			modrinth_url: "https://modrinth.com/mod/leicraftclient/version/modrinth-3.7.0",
			modrinth_error: null,
		});
		expect(FakeModrinth.published).toHaveLength(1);
	});

	test("a build that never finishes fails after the timeout", async () => {
		await publish({ mode: "gitlab_new", version: "3.6.0", changelog: "slow build" }, admin.token);

		// backdate the release beyond the build window
		await DB.instance()
			.update(DB.Tables.releases)
			.set({ created_at: Date.now() - ReleaseHandler.BUILD_TIMEOUT_MS - 1000 })
			.where(eq(DB.Tables.releases.version, "3.6.0"));

		await ReleaseHandler.syncPending();
		const timedOut = await makeAPIRequest(
			"/v1/admin/releases/3.6.0",
			{ authToken: admin.token },
			200,
		);
		expect(timedOut).toMatchObject({ status: "failed" });
		expect(timedOut.error_message).toBe("Timed out waiting for the build to attach the jar");
	});

	test("editing updates the website and the GitLab release notes", async () => {
		await publish({ mode: "gitlab_new", version: "3.4.0", changelog: "original" }, admin.token);
		finishBuild("3.4.0");
		await ReleaseHandler.syncPending();

		await makeAPIRequest("/v1/admin/releases/3.4.0", {
			method: "PUT",
			authToken: admin.token,
			body: { title: "LeiCraftClient 3.4.0", changelog: "edited" },
		});

		expect(FakeGitLab.updatedNotes).toEqual([{ tag: "v3.4.0", description: "edited" }]);
		expect(await makeAPIRequest("/v1/releases/3.4.0", {}, 200)).toMatchObject({
			title: "LeiCraftClient 3.4.0",
			changelog: "edited",
		});

		await makeAPIRequest(
			"/v1/admin/releases/9.9.9",
			{ method: "PUT", authToken: admin.token, body: { changelog: "x" } },
			404,
		);
		await makeAPIRequest(
			"/v1/admin/releases/3.4.0",
			{ method: "PUT", authToken: admin.token, body: {} },
			400,
		);
	});

	test("deleting removes the release from the website only", async () => {
		await publish({ mode: "gitlab_new", version: "3.5.0", changelog: "bye" }, admin.token);
		finishBuild("3.5.0");
		await ReleaseHandler.syncPending();

		await makeAPIRequest(
			"/v1/admin/releases/3.5.0",
			{ method: "DELETE", authToken: admin.token },
			200,
		);

		await makeAPIRequest("/v1/releases/3.5.0", {}, 404);
		await makeAPIRequest("/v1/admin/releases/3.5.0", { authToken: admin.token }, 404);
		// the GitLab release still exists (deleting it there is a GitLab-side decision)
		expect(FakeGitLab.created.map((entry) => entry.tag)).toContain("v3.5.0");
	});

	test("lists GitLab releases as import candidates, marking the imported ones", async () => {
		FakeGitLab.setRelease("v4.0.0-pre.1", { description: "pre" });
		FakeGitLab.setRelease("v4.0.0", { description: "stable" });
		await publish({ mode: "gitlab_existing", tag: "v4.0.0" }, admin.token);

		const candidates = await makeAPIRequest("/v1/admin/releases/import-candidates", {
			authToken: admin.token,
		});
		expect(candidates).toHaveLength(2);
		expect(candidates.find((candidate: any) => candidate.version === "4.0.0").imported).toBe(true);
		expect(candidates.find((candidate: any) => candidate.version === "4.0.0-pre.1")).toMatchObject({
			imported: false,
			// the notes are the changelog default; no jar yet while its pipeline runs
			description: "pre",
			has_jar: false,
		});

		await makeAPIRequest("/v1/admin/releases/import-candidates", { authToken: user.token }, 403);
	});
});
