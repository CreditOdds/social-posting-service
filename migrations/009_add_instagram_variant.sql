-- Existing posts remain excluded from automatic Instagram publishing.
ALTER TABLE social_posts
  ADD COLUMN instagram_text TEXT DEFAULT NULL AFTER twitter_text,
  ADD COLUMN instagram_image_url VARCHAR(500) DEFAULT NULL AFTER image_url;
