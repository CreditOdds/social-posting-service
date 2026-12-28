// Instagram API with Facebook Login. Use the linked Page's access token,
// keeping it out of URLs and out of logged API errors.
const GRAPH = 'https://graph.facebook.com/v25.0';

async function graph(path, body, timeout = 12000) {
  const response = await fetch(`${GRAPH}/${path}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Authorization: `Bearer ${process.env.FACEBOOK_PAGE_ACCESS_TOKEN}`,
      'Content-Type': 'application/json',
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const data = await response.json();
  if (!response.ok || data.error) {
    throw new Error(`Instagram Graph API error (${response.status}): ${data.error?.message || response.statusText}`);
  }
  return data;
}

async function post({ text, linkUrl, imageUrl }) {
  const accountId = process.env.INSTAGRAM_ACCOUNT_ID;
  if (!accountId || !process.env.FACEBOOK_PAGE_ACCESS_TOKEN) {
    throw new Error('INSTAGRAM_ACCOUNT_ID and FACEBOOK_PAGE_ACCESS_TOKEN are required');
  }
  if (!imageUrl) throw new Error('Instagram requires a public JPEG URL');
  if (!text?.trim() || text.length > 2200) throw new Error('Instagram requires a caption of 1 to 2200 characters');

  const container = await graph(`${accountId}/media`, { image_url: imageUrl, caption: text });
  if (!container.id) throw new Error('Instagram did not return a container ID');

  // Single photos can publish immediately. If Meta accepted the publish but
  // the response was lost, check before letting the scheduler create a duplicate.
  let postId;
  try {
    const published = await graph(`${accountId}/media_publish`, { creation_id: container.id });
    if (!published.id) throw new Error('Instagram did not return a media ID');
    postId = published.id;
  } catch (err) {
    const status = await graph(`${container.id}?fields=status_code`).catch(() => null);
    if (status?.status_code === 'PUBLISHED') {
      console.warn('Instagram confirmed publication without a media ID. Skipping comment and permalink.');
      return { postId: null, postUrl: null };
    }
    throw err;
  }

  // Never retry a successful publish because a comment or lookup failed.
  // The numeric media ID is not the shortcode in /p/<shortcode>/.
  if (linkUrl) {
    await graph(`${postId}/comments`, { message: linkUrl }, 5000)
      .catch(err => console.warn('Instagram link comment failed:', err.message));
  }
  const media = await graph(`${postId}?fields=permalink`, null, 5000)
    .catch(err => console.warn('Instagram permalink lookup failed:', err.message));
  return { postId, postUrl: media?.permalink || null };
}

module.exports = { post };
