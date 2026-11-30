/**
 * Step lists for the connect wizard (PHASE6-SPEC 6b.3). Data, not markup: the screens render these.
 * Google's Console wording changes; these are as of 2026-11 and must be checked against the live
 * Console before release (spec "verify" note). Links open only on a tap, never automatically.
 */

export const CONSOLE_URL = "https://console.cloud.google.com/";
export const DRIVE_API_LIBRARY_URL =
  "https://console.cloud.google.com/apis/library/drive.googleapis.com";
export const SERVICE_ACCOUNTS_URL = "https://console.cloud.google.com/iam-admin/serviceaccounts";
export const THIRD_PARTY_ACCESS_URL = "https://myaccount.google.com/permissions";

export type GuideStep = {
  /** Plain sentence(s). Placeholders are already substituted. */
  text: string;
  /** Text the user copies (the redirect URI, an email); a copy button is shown when set. */
  copy?: string;
  /** A Console deep link, opened by a tap. */
  open?: { label: string; href: string };
};

export const IN_PRODUCTION_WARNING =
  "Publish the app: set Publishing status to In production. In Testing mode Google deletes the connection every 7 days and SoundBucket will ask you to reconnect weekly.";

export const SHARED_DRIVE_WARNING =
  "Uploads only work in a Google Workspace Shared Drive. A service account has no storage of its own, so a folder in My Drive can be played but not written to.";

/** Mode A (your own Google app). `redirectUri` is the server's exact callback URL. */
export function ownAppGuide(redirectUri: string): { steps: GuideStep[]; warning: string } {
  const uri = redirectUri || "(the redirect address shown on this server)";
  return {
    warning: IN_PRODUCTION_WARNING,
    steps: [
      {
        text: "Open the Google Cloud Console and sign in with the Google account that owns the Drive. Click the project picker at the top, choose New project, name it SoundBucket, click Create, and make sure it is selected.",
        open: { label: "Open Google Cloud Console", href: CONSOLE_URL },
      },
      {
        text: "Open the menu (☰), then APIs & Services → Library. Search for Google Drive API, open it and click Enable.",
        open: { label: "Open Google Drive API", href: DRIVE_API_LIBRARY_URL },
      },
      {
        text: "Open the menu (☰), then APIs & Services → OAuth consent screen (newer Consoles: Google Auth platform) and click Get started. App name: SoundBucket. User support email: yours. Next. Audience: External. Next. Contact email: yours. Next, tick the policy box, Continue, Create.",
      },
      {
        text: "In the left menu open Audience (older Consoles: OAuth consent screen). Under Publishing status click Publish app, then Confirm. It must now read In production. You do not need to submit for verification; Google will show an unverified app screen, which is expected for your own app.",
      },
      {
        text: "In the left menu open Data Access, click Add or remove scopes, search for drive, and tick drive.readonly (see and play). If you want uploads too, tick drive (the full Drive scope). Update, then Save. The wizard's next step says which one matches your choice.",
      },
      {
        text: "In the left menu open Clients (older Consoles: Credentials → Create credentials → OAuth client ID). Click Create client. Application type: Web application. Name: SoundBucket. Under Authorized redirect URIs click Add URI and paste the address below exactly, with no trailing slash. Click Create.",
        copy: uri,
      },
      {
        text: "A dialog shows a Client ID and a Client secret. Copy both and paste them into the fields below. The secret can be shown again later on the client's page.",
      },
      {
        text: "Choose Read only (play) or Read and upload to match the scope you added, then click Connect with Google. Google says it hasn't verified this app: click Advanced, then Go to SoundBucket (unsafe). It is your own app. Tick the Drive permission and Continue.",
      },
    ],
  };
}

/** Mode B (service account plus a shared folder). */
export function serviceAccountGuide(): { steps: GuideStep[]; warning: string } {
  return {
    warning: SHARED_DRIVE_WARNING,
    steps: [
      {
        text: "In the Cloud Console create or select a project (as in the first step of the app guide) and enable the Google Drive API.",
        open: { label: "Open Google Cloud Console", href: CONSOLE_URL },
      },
      {
        text: "Open the menu (☰), then IAM & Admin → Service Accounts, and click + Create service account. Name it soundbucket, click Create and continue, skip the roles, then Done.",
        open: { label: "Open Service Accounts", href: SERVICE_ACCOUNTS_URL },
      },
      {
        text: "Click the new account, open the Keys tab, then Add key → Create new key → JSON → Create. A .json file downloads. If Create is greyed out, your organisation blocks key creation: ask your Google Workspace or Cloud admin to allow it, or use My own Google app instead.",
      },
      {
        text: "Copy the account's email address (it ends in iam.gserviceaccount.com) from the account's page. You will share your folder with it.",
      },
      {
        text: "In Google Drive, right-click your audio folder, choose Share, paste that email, set the role to Viewer (read only), and click Send with Notify people unticked. For uploads you need a Shared Drive: open the shared drive, choose Manage members, add the email as Content manager, and put the folder inside that shared drive.",
      },
      {
        text: "Back here, choose the .json file (it is read in this browser, sent once, and never stored) and paste the folder link. The wizard then shows what it found.",
      },
    ],
  };
}

/** Mode C: nothing for the user to create; one button. */
export const QUICK_CONNECT_STEPS: GuideStep[] = [
  {
    text: "Choose Connect Google Drive and sign in with Google. SoundBucket creates a folder named SoundBucket in your Drive.",
  },
  {
    text: "Put your audio in that folder with SoundBucket's Upload screen. Files you add in the Drive website are not visible to SoundBucket unless you choose them.",
  },
];

/** Steps for "Sign in with Google" when the server's app can see the whole Drive. */
export const SIGN_IN_BROAD_STEPS: GuideStep[] = [
  {
    text: "Choose Sign in with Google. Google may say it hasn't verified this app. That is expected: click Advanced, then Go to SoundBucket.",
  },
  {
    text: "Allow access to Google Drive. Then you will pick the folder that holds your audio.",
  },
];

/** Every step list (for the test that each step has text). */
export function allGuideSteps(redirectUri: string): GuideStep[] {
  return [
    ...ownAppGuide(redirectUri).steps,
    ...serviceAccountGuide().steps,
    ...QUICK_CONNECT_STEPS,
    ...SIGN_IN_BROAD_STEPS,
  ];
}
