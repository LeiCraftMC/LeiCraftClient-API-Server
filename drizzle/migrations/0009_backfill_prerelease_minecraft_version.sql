-- Custom SQL migration file, put your code below! --
-- The 2.0.0 pre-releases were built for Minecraft 26.3 too (gradle.properties at their tags);
-- 0007 only covered the stable releases, and the sync re-reads versions only for a day.
UPDATE `releases` SET `minecraft_version` = '26.3'
WHERE `minecraft_version` IS NULL AND `status` = 'published' AND `version` IN ('2.0.0-pre.1', '2.0.0-pre.2', '2.0.0-pre.5');
