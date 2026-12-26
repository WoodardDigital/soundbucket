/**
 * The root layout's line to the upload queue without importing it (the queue stays out of the
 * startup bundle). Uploads exist only once the upload page has loaded the queue, which then fills
 * these in; until then there is nothing to resume.
 */
export const uploadHooks: {
  onSignedIn?: () => void;
  setOnline?: (online: boolean) => void;
} = {};
