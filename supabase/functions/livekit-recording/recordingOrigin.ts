export type RecordingOriginFailure =
  | "invalid_template_url"
  | "invalid_request_origin"
  | "insecure_origin"
  | "unapproved_origin"
  | "cross_origin_template"
  | "invalid_template_path";

export type RecordingOriginValidation =
  | {
    valid: true;
    originHostname: string;
    templateHostname: string;
  }
  | {
    valid: false;
    reason: RecordingOriginFailure;
    originHostname: string | null;
    templateHostname: string | null;
    templatePath: string | null;
    sameOrigin: boolean;
  };

export function isAllowedStatisticsLoverHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.$/, "");
  return host === "statistics-lover.vercel.app"
    || host === "statistics-lover-statistics-lover.vercel.app"
    || /^statistics-lover-[a-z0-9-]+-statistics-lover\.vercel\.app$/i.test(host)
    || host === "statistics-lover.hiddenlovewithstatistics.workers.dev"
    || /^[a-f0-9]{6,16}-statistics-lover\.hiddenlovewithstatistics\.workers\.dev$/i.test(host)
    || host === "feature-integrated-live-classroom-attendance-statistics-lover.hiddenlovewithstatistics.workers.dev";
}

export function validateRecordingTemplateUrl(
  requestOrigin: string,
  templateBaseUrl: string,
): RecordingOriginValidation {
  let templateUrl: URL;
  try {
    templateUrl = new URL(templateBaseUrl);
  } catch {
    return {
      valid: false,
      reason: "invalid_template_url",
      originHostname: null,
      templateHostname: null,
      templatePath: null,
      sameOrigin: false,
    };
  }

  let originUrl: URL;
  try {
    originUrl = new URL(requestOrigin);
  } catch {
    return {
      valid: false,
      reason: "invalid_request_origin",
      originHostname: null,
      templateHostname: templateUrl.hostname.toLowerCase(),
      templatePath: templateUrl.pathname,
      sameOrigin: false,
    };
  }

  const originHostname = originUrl.hostname.toLowerCase();
  const templateHostname = templateUrl.hostname.toLowerCase();
  const sameOrigin = templateUrl.origin === originUrl.origin;

  if (originUrl.protocol !== "https:") {
    return { valid: false, reason: "insecure_origin", originHostname, templateHostname, templatePath: templateUrl.pathname, sameOrigin };
  }
  if (!isAllowedStatisticsLoverHostname(originHostname)) {
    return { valid: false, reason: "unapproved_origin", originHostname, templateHostname, templatePath: templateUrl.pathname, sameOrigin };
  }
  if (!sameOrigin || templateUrl.username || templateUrl.password) {
    return { valid: false, reason: "cross_origin_template", originHostname, templateHostname, templatePath: templateUrl.pathname, sameOrigin };
  }
  if (templateUrl.pathname !== "/recording-template" || templateUrl.search || templateUrl.hash) {
    return { valid: false, reason: "invalid_template_path", originHostname, templateHostname, templatePath: templateUrl.pathname, sameOrigin };
  }

  return { valid: true, originHostname, templateHostname };
}
