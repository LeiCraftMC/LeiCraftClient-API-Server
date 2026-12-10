-- Custom SQL migration file, put your code below! --
-- The releases published before releases recorded their Minecraft version (2.0.0, 2.1.0, 2.1.1)
-- were built for 26.3 (checked against the tags' gradle.properties on 2026-12-09). Everything
-- else (pending, failed, other versions) stays NULL: the release sync reads it from its own tag.
UPDATE `releases` SET `minecraft_version` = '26.3'
WHERE `minecraft_version` IS NULL
	AND `status` = 'published'
	AND `version` IN ('2.0.0', '2.1.0', '2.1.1');
