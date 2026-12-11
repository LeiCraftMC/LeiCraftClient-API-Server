import { eq, sql } from "drizzle-orm";
import { DB } from "../../db";
import { CatalogRanking } from "./ranking";

/**
 * Everyone follows the official page from the start: a new account on its first login, every
 * existing account when the official page is created (migration 0010 did the same for the accounts
 * and the official page that existed before). Unfollowing it is up to the user and sticks: nothing
 * makes them follow it again.
 */
export class DefaultFollows {
	/** A just created account follows the official page, if there is one. */
	static async forNewUser(userID: number) {
		const db = DB.instance();
		const official = await db
			.select({ id: DB.Tables.pages.id })
			.from(DB.Tables.pages)
			.where(eq(DB.Tables.pages.category, "official"))
			.get();
		if (!official) return;

		const inserted = await db
			.insert(DB.Tables.pageFollows)
			.values({ user_id: userID, page_id: official.id })
			.onConflictDoNothing()
			.returning({ page_id: DB.Tables.pageFollows.page_id })
			.get();
		if (inserted) {
			await CatalogRanking.adjustFollowerCount(official.id, 1);
		}
	}

	/** Every existing account follows the just created official page. */
	static async forOfficialPage(pageID: number) {
		// A synchronous callback: one real transaction for the insert and the recount.
		DB.instance().transaction((tx) => {
			tx.run(sql`
				INSERT OR IGNORE INTO ${DB.Tables.pageFollows} (user_id, page_id)
				SELECT ${DB.Tables.users.id}, ${pageID} FROM ${DB.Tables.users}
			`);
			tx.run(sql`
				UPDATE ${DB.Tables.pages}
				SET follower_count = (
					SELECT count(*) FROM ${DB.Tables.pageFollows}
					WHERE ${DB.Tables.pageFollows.page_id} = ${pageID}
				)
				WHERE ${DB.Tables.pages.id} = ${pageID}
			`);
		});
	}
}
