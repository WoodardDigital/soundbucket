export interface CorsRule {
  AllowedOrigins?: string[];
  AllowedMethods?: string[];
  AllowedHeaders?: string[];
  ExposeHeaders?: string[];
  MaxAgeSeconds?: number;
}

export interface CorsAnalysis {
  /** `<audio src>` needs no CORS, so always true. */
  playback: boolean;
  /** fetch() into OPFS: needs GET+HEAD, Range header. */
  download: boolean;
  /** Browser upload: PUT, content-type header, ETag exposed. */
  upload: boolean;
  problems: string[];
}

const lower = (xs: string[] | undefined) => (xs ?? []).map((x) => x.toLowerCase());

function originAllowed(rule: CorsRule, origin: string): boolean {
  const o = origin.toLowerCase();
  return lower(rule.AllowedOrigins).some((a) => a === "*" || a === o);
}

function headerAllowed(rule: CorsRule, header: string): boolean {
  return lower(rule.AllowedHeaders).some((h) => h === "*" || h === header);
}

export function analyzeCors(rules: CorsRule[] | null, origin: string | undefined): CorsAnalysis {
  const problems: string[] = [];
  const result: CorsAnalysis = { playback: true, download: false, upload: false, problems };

  if (!origin) {
    problems.push("SB_PUBLIC_URL is not set, so CORS cannot be checked against an origin");
    return result;
  }
  if (!rules || rules.length === 0) {
    problems.push("Bucket has no CORS configuration: browser downloads and uploads will fail");
    return result;
  }
  const matching = rules.filter((r) => originAllowed(r, origin));
  if (matching.length === 0) {
    problems.push(`No CORS rule allows origin ${origin}`);
    return result;
  }

  const methodsOk = (rule: CorsRule, ms: string[]) => {
    const have = lower(rule.AllowedMethods);
    return ms.every((m) => have.includes(m.toLowerCase()));
  };

  result.download = matching.some(
    (r) => methodsOk(r, ["GET", "HEAD"]) && headerAllowed(r, "range"),
  );
  result.upload = matching.some(
    (r) =>
      methodsOk(r, ["PUT"]) &&
      headerAllowed(r, "content-type") &&
      lower(r.ExposeHeaders).includes("etag"),
  );

  if (!result.download) {
    problems.push(
      `Downloads (OPFS): a rule for ${origin} must allow methods GET and HEAD and the Range header`,
    );
  }
  if (!result.upload) {
    problems.push(
      `Uploads: a rule for ${origin} must allow PUT, the Content-Type header and expose ETag`,
    );
  }
  return result;
}

export function suggestedCorsConfig(origin: string): { CORSRules: Required<CorsRule>[] } {
  return {
    CORSRules: [
      {
        AllowedOrigins: [origin],
        AllowedMethods: ["GET", "HEAD", "PUT"],
        AllowedHeaders: ["*"],
        ExposeHeaders: ["ETag", "Content-Length", "Content-Range", "Accept-Ranges"],
        MaxAgeSeconds: 3600,
      },
    ],
  };
}
