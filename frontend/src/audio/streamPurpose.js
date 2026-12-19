// purpose is outside the stream HMAC: one signed URL plays interactively or,
// with this flag, downloads a complete source at background priority.
export function forDownload(url) {
  if (typeof url !== 'string' || !/\/api\/stream-proxy\?/.test(url) || /[?&]purpose=/.test(url)) return url;
  return `${url}&purpose=download`;
}
