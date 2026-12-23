/** A file's bytes as a data: URL, or an error that says `failure` when the browser can't read it. */
export const dataUrl = (file, failure) => new Promise((resolve, reject) => {
  const reader = new FileReader();
  reader.onload = () => resolve(String(reader.result));
  reader.onerror = () => reject(new Error(failure));
  reader.readAsDataURL(file);
});
