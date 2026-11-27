-- Numbers are now fetched only when someone looks at them: drop the background stats jobs.
DELETE FROM `jobs` WHERE `kind` IN ('metrics.sync', 'metrics.post');
