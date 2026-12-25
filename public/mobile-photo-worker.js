// 一次只解码一张照片，避免批量选择时同时持有多张全尺寸位图。
self.onmessage = async ({ data: { file, limit, quality, preserveSizedJpeg = false } }) => {
  let bitmap;
  try {
    bitmap = await createImageBitmap(file);
    const scale = Math.min(1, limit / Math.max(bitmap.width, bitmap.height));
    if (scale === 1 && (preserveSizedJpeg || file.size <= 1024 * 1024)) {
      self.postMessage(file);
      return;
    }
    const canvas = new OffscreenCanvas(Math.max(1, Math.round(bitmap.width * scale)),
      Math.max(1, Math.round(bitmap.height * scale)));
    canvas.getContext('2d').drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    bitmap.close();
    bitmap = null;
    const blob = await canvas.convertToBlob({ type: 'image/jpeg', quality });
    self.postMessage(blob.type === 'image/jpeg' && blob.size ? blob : null);
  } catch {
    self.postMessage(null);
  } finally {
    bitmap?.close();
  }
};
