import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const sharedPreviewFile = "apps/web/components/GeneratedImagePreview.tsx";
const apiRateLimitFile = "apps/api/src/rate-limit-runtime.ts";
const webApiFile = "apps/web/lib/api/images.ts";
const previewConsumerFiles = [
  "apps/web/app/favorites/page.tsx",
  "apps/web/app/chat/ChatWorkspace.tsx",
  "apps/web/app/history/HistoryLibrary.tsx",
  "apps/web/app/images/[imageId]/page.tsx"
];
const listPreviewConsumerFiles = [
  "apps/web/app/favorites/FavoritesGallery.tsx",
  "apps/web/app/chat/GenerationTurn.tsx",
  "apps/web/app/history/HistoryLibrary.tsx"
];

test("shared preview button guards empty image sources with hover CTA and ratio badge", async () => {
  const content = await readFile(sharedPreviewFile, "utf8");

  assert.match(content, /const thumbnailSrc = resolveImageSrc\(image\.thumbnailUrl, image\.publicUrl\);/);
  assert.match(content, /thumbnailSrc \? \(/);
  assert.match(content, /src=\{thumbnailSrc\}/);
  assert.match(content, /loading="lazy"/);
  assert.match(content, /decoding="async"/);
  assert.match(content, /Sparkles/);
  assert.match(content, /查看原图/);
  assert.match(content, /比例 \{formatImageAspectRatio\(image\.width, image\.height\)\}/);
  assert.match(content, /style=\{\{ aspectRatio: `\$\{image\.width\} \/ \$\{image\.height\}` \}\}/);
});

test("shared lightbox renders the current image source in a proportional loading frame", async () => {
  const content = await readFile(sharedPreviewFile, "utf8");

  const dialog = await readFile("apps/web/components/ImageDialog.tsx", "utf8");
  assert.match(dialog, /dialog\.showModal\(\)/);
  assert.match(content, /insideDialog \? \([\s\S]*<ImageDialog/);
  assert.match(content, /const fallbackSrc = resolveImageSrc\(image\.thumbnailUrl, image\.publicUrl\);/);
  assert.match(content, /controller\.abort\(\)/);
  assert.match(content, /const \[isImageLoaded, setIsImageLoaded\] = useState\(false\);/);
  assert.match(content, /apiFetch<\{ url: string; expiresAt: string \}>/);
  assert.match(content, /`\/api\/images\/\$\{image\.id\}\/preview-url`/);
  assert.match(content, /setLightboxSrc\(fullSizeSrc\);/);
  assert.match(content, /src=\{lightboxSrc\}/);
  assert.match(content, /onLoad=\{\(\) => setIsImageLoaded\(true\)\}/);
  assert.match(content, /object-contain/);
  assert.match(content, /style=\{lightboxFrameStyle\(image\.width, image\.height\)\}/);
  assert.match(content, /\{image\.width\} × \{image\.height\}/);
  assert.match(content, /比例 \{formatImageAspectRatio\(image\.width, image\.height\)\}/);
});

test("web image elements do not bind potentially empty API URLs directly to src", async () => {
  const unsafeBindings = [
    [sharedPreviewFile, /src=\{image\.(thumbnailUrl|publicUrl)\}/],
    ["apps/web/app/admin/page.tsx", /src=\{(?:image|selectedDetail\.data\.image)\.thumbnailUrl\}/],
    ["apps/web/app/chat/GenerationTurn.tsx", /src=\{image\.(thumbnailUrl|publicUrl)\}/]
  ];

  for (const [file, pattern] of unsafeBindings) {
    const content = await readFile(file, "utf8");
    assert.doesNotMatch(content, pattern, `${file} should sanitize image URLs before rendering img src`);
  }
});

test("web image src resolver sends signed local file URLs to the API origin", async () => {
  const content = await readFile(webApiFile, "utf8");

  assert.match(content, /normalized\.startsWith\("\/api\/files\/"\)/);
  assert.match(content, /return `\$\{apiBaseUrl\}\$\{normalized\}`;/);
});

test("user-facing pages wire the shared lightbox into generated image surfaces", async () => {
  for (const file of previewConsumerFiles) {
    const content = await readFile(file, "utf8");
    assert.match(content, /GeneratedImageLightbox/);
    if (file.endsWith("ChatWorkspace.tsx")) {
      assert.match(content, /<GeneratedImageLightbox image=\{preview\} onClose=\{\(\) => setPreview\(null\)\}/);
    } else if (file.endsWith("favorites/page.tsx")) {
      assert.match(content, /<GeneratedImageLightbox[\s\S]*ariaLabel="收藏原图预览"/);
      assert.match(content, /<ImageActionSheet/);
    } else assert.match(content, /selectedPreviewImage/);
  }
});

test("gallery surfaces use the shared preview button", async () => {
  for (const file of listPreviewConsumerFiles) {
    const content = await readFile(file, "utf8");
    if (file.endsWith("FavoritesGallery.tsx")) {
      assert.match(content, /aria-haspopup="dialog"/);
      assert.match(content, /onClick=\{\(\) => onOpen\(image\)\}/);
      assert.match(content, /<ImageMasonryGrid[\s\S]*onPreview=\{onPreview\}/);
      const grid = await readFile("apps/web/components/ImageMasonryGrid.tsx", "utf8");
      assert.match(grid, /<GalleryThumbnail[\s\S]*onPreview=\{\(\) => onPreview\(image\)\}/);
      assert.match(grid, /loading="lazy"/);
    } else {
      assert.match(content, /GeneratedImagePreviewButton/);
    }
    if (file.endsWith("GenerationTurn.tsx")) {
      const page = await readFile("apps/web/app/chat/ChatWorkspace.tsx", "utf8");
      assert.match(content, /onOpen=\{\(\) => onPreview\(image\)\}/);
      assert.match(page, /<GenerationTurn\b[\s\S]*onPreview=\{setPreview\}/);
      assert.match(page, /images=\{thread\.images\.filter\(\(image\) => image\.taskId === task\.id\)\}/);
    } else if (file.endsWith("HistoryLibrary.tsx")) {
      assert.match(content, /<ImageMasonryGrid[\s\S]*onPreview=\{openPreview\}/);
      assert.match(content, /onOpen=\{\(\) => openPreview\(image\)\}/);
    }
  }
});

test("history and favorite details keep explicit navigation to the full image record", async () => {
  const history = await readFile("apps/web/app/history/HistoryLibrary.tsx", "utf8");
  const favoriteDetails = await readFile("apps/web/app/favorites/FavoriteDetails.tsx", "utf8");

  assert.match(history, /href=\{`\/images\/\$\{image\.id\}`\}/);
  assert.match(history, /详情/);
  assert.match(favoriteDetails, /href=\{`\/images\/\$\{image\.id\}`\}/);
  assert.match(favoriteDetails, /完整详情/);
});

test("image detail page surfaces the real aspect ratio in both preview and metadata", async () => {
  const content = await readFile("apps/web/app/images/[imageId]/page.tsx", "utf8");

  assert.match(content, /GeneratedImagePreviewButton/);
  assert.match(content, /formatImageAspectRatio\(image\.width, image\.height\)/);
  assert.match(content, /实际比例/);
});

test("api rate limits full-size preview URL requests separately from downloads", async () => {
  const content = await readFile(apiRateLimitFile, "utf8");

  assert.match(content, /id: "preview-url"/);
  assert.match(content, /pattern: \/\^\\\/api\\\/images\\\/\[\^\/\]\+\\\/preview-url\$\//);
  assert.match(content, /RATE_LIMIT_PREVIEW_MAX/);
});
