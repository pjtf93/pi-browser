export const HOST_NAME = "com.pi.browser";
// Derived from the public key in extension/manifest.json ("key"), so the ID is stable for unpacked installs.
export const EXTENSION_ID = "ededcecagjbbpmadbdaaihpcpjkimihd";
export const PROTOCOL_VERSION = 1;
// Chrome rejects native-host -> extension messages above 1 MB.
export const MAX_TO_CHROME = 1024 * 1024;
export const MAX_FRAME = 64 * 1024 * 1024;
