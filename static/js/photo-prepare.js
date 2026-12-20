// Photo preparation, loaded by prepareImage() in photos.js.
// TypeSafe accepts PNG or JPEG, 280 to 1568 pixels per side, rotated upright (https://docs.typesafe.ai/images).
const MIN = 280;
const MAX = 1568;

// Resize a picked file into the accepted range and re-encode it as a baseline JPEG. Browsers apply
// EXIF orientation when decoding, so the pixels that reach the model are upright.
export async function prepareImage(file) {
  if (!file.type.startsWith("image/")) throw new Error("Choose a PNG or JPEG image.");
  const bitmap = await createImageBitmap(file, { imageOrientation: "from-image" });
  let scale = Math.min(1, MAX / Math.max(bitmap.width, bitmap.height));
  if (Math.min(bitmap.width, bitmap.height) * scale < MIN) scale = MIN / Math.min(bitmap.width, bitmap.height);
  const width = Math.round(bitmap.width * scale);
  const height = Math.round(bitmap.height * scale);
  if (width > MAX || height > MAX)
    throw new Error(`That image is too narrow: each side must fit between ${MIN} and ${MAX} pixels after resizing.`);
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#fff";
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  bitmap.close?.();
  const url = canvas.toDataURL("image/jpeg", 0.88);
  return { format: "jpg", data_base64: url.split(",")[1], width, height, url, name: file.name };
}
