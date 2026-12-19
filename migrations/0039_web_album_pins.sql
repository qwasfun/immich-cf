-- A personal Web preference, independent of the frozen AlbumV2 sync revision.
ALTER TABLE albums ADD COLUMN web_pinned INTEGER NOT NULL DEFAULT 0 CHECK(web_pinned IN (0,1));
