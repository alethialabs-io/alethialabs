-- The words lib/dead-paths.ts lists are answered 404 before any organization is looked up, and no
-- organization can take one from now on. One that already holds such a slug would lose its pages, so
-- it moves to `<slug>-org`, or `<slug>-org-2`, `-3`, … when that is taken: the change an owner makes in
-- Settings, General, and can make again to pick another name. Words with a dot could never be a slug,
-- and `blog` was reserved before this, so neither is here.
DO $$
DECLARE
	held record;
	candidate text;
	n integer;
BEGIN
	FOR held IN
		SELECT "id", "slug" FROM "organization"
		WHERE "slug" IN (
			'services', 'service', 'consulting', 'consultancy', 'agency', 'solutions', 'products',
			'portfolio', 'clients', 'careers', 'jobs', 'team', 'wp-admin', 'wp-content', 'wp-includes',
			'phpmyadmin', 'cgi-bin'
		)
	LOOP
		candidate := held."slug" || '-org';
		n := 2;
		WHILE EXISTS (SELECT 1 FROM "organization" WHERE "slug" = candidate) LOOP
			candidate := held."slug" || '-org-' || n;
			n := n + 1;
		END LOOP;
		UPDATE "organization" SET "slug" = candidate WHERE "id" = held."id";
	END LOOP;
END $$;
