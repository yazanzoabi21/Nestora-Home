import { escapeHtml } from "../order-email-worker/render.ts";
import { publicImageUrl } from "../order-email-worker/product-images.ts";

export type Locale = "en" | "ar";

export interface NewsletterContent {
  subject: string;
  message: string;
  ctaLabel: string | null;
  ctaUrl: string | null;
  imageUrl: string | null;
}

export interface RenderOptions {
  origin: string;
  projectUrl: string;
  unsubscribeUrl: string;
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
  language: Locale;
}

const LABELS: Record<
  Locale,
  { tagline: string; footer: string; unsubscribe: string; visit: string }
> = {
  en: {
    tagline: "Elevating everyday living",
    footer: "You are receiving this email from Nestora Home.",
    unsubscribe: "Unsubscribe from these emails",
    visit: "Visit our store",
  },
  ar: {
    tagline: "نرتقي بتفاصيل حياتك اليومية",
    footer: "تصلك هذه الرسالة من نستورا هوم.",
    unsubscribe: "إلغاء الاشتراك في هذه الرسائل",
    visit: "زيارة المتجر",
  },
};

/** Arabic when the first letter of the content is Arabic; the email is then laid out RTL. */
export function contentLanguage(...values: string[]): Locale {
  const match = /[\p{L}]/u.exec(values.join(" "));
  return match && /\p{Script=Arabic}/u.test(match[0]) ? "ar" : "en";
}

/** Only https links or site-relative paths are allowed; relative paths resolve against the store. */
export function safeLink(value: string | null, origin: string): string | null {
  if (!value) return null;
  try {
    const url = value.startsWith("/") && !value.startsWith("//")
      ? new URL(value, origin)
      : new URL(value);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    return url.href;
  } catch {
    return null;
  }
}

function paragraphs(message: string): string[] {
  return message.replace(/\r\n?/g, "\n").split(/\n{2,}/).map((part) =>
    part.trim()
  )
    .filter(Boolean);
}

export function renderNewsletter(
  content: NewsletterContent,
  options: RenderOptions,
): RenderedEmail {
  const language = contentLanguage(content.subject, content.message);
  const dir = language === "ar" ? "rtl" : "ltr";
  const align = language === "ar" ? "right" : "left";
  const labels = LABELS[language];
  const subject = content.subject.replace(/[\r\n]+/g, " ").trim();
  const ctaUrl = content.ctaLabel
    ? safeLink(content.ctaUrl, options.origin)
    : null;
  const imageUrl = publicImageUrl(
    content.imageUrl,
    options.origin,
    options.projectUrl,
  );
  const unsubscribe = escapeHtml(options.unsubscribeUrl);
  const font = language === "ar"
    ? "Tahoma,'Segoe UI',Arial,sans-serif"
    : "'Segoe UI',Helvetica,Arial,sans-serif";

  const body = paragraphs(content.message).map((part) =>
    `<p style="margin:0 0 16px;font-size:16px;line-height:1.7;color:#4a4a43;">${
      escapeHtml(part).replace(/\n/g, "<br>")
    }</p>`
  ).join("");

  const image = imageUrl
    ? `<tr><td style="padding:0;"><img src="${
      escapeHtml(imageUrl)
    }" width="600" alt="" style="display:block;width:100%;max-width:600px;height:auto;border:0;"></td></tr>`
    : "";

  const button = ctaUrl && content.ctaLabel
    ? `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:8px 0 4px;"><tr><td style="border-radius:999px;background:#6B7D5E;"><a href="${
      escapeHtml(ctaUrl)
    }" style="display:inline-block;padding:14px 30px;font-size:15px;font-weight:700;color:#ffffff;text-decoration:none;border-radius:999px;">${
      escapeHtml(content.ctaLabel)
    }</a></td></tr></table>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="${language}" dir="${dir}">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="color-scheme" content="light">
<title>${escapeHtml(subject)}</title>
</head>
<body style="margin:0;padding:0;background:#faf8f5;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background:#faf8f5;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" border="0" dir="${dir}" style="width:100%;max-width:600px;background:#ffffff;border:1px solid #e8dccf;border-radius:20px;overflow:hidden;font-family:${font};text-align:${align};">
<tr><td style="padding:22px 28px;background:#1f2a1f;">
<table role="presentation" cellpadding="0" cellspacing="0" border="0" dir="${dir}"><tr>
<td valign="middle" style="padding:0;"><img src="${
    escapeHtml(options.origin)
  }/images/logo-bg.png" width="42" height="42" alt="Nestora Home" style="display:block;width:42px;height:42px;border:0;border-radius:10px;"></td>
<td valign="middle" style="padding:0 12px;"><div style="font-size:19px;font-weight:800;color:#ffffff;">Nestora Home</div><div style="font-size:12px;color:#d8e5cf;">${labels.tagline}</div></td>
</tr></table>
</td></tr>
${image}
<tr><td style="padding:30px 28px 26px;">
<h1 style="margin:0 0 18px;font-size:24px;line-height:1.35;font-weight:800;color:#1f2a1f;">${
    escapeHtml(subject)
  }</h1>
${body}
${button}
</td></tr>
<tr><td style="padding:20px 28px;background:#f4eee6;border-top:1px solid #e8dccf;font-size:12px;line-height:1.7;color:#6f6a61;">
${labels.footer}<br>
<a href="${
    escapeHtml(options.origin)
  }" style="color:#6B7D5E;font-weight:700;text-decoration:none;">${labels.visit}</a>
&nbsp;·&nbsp;
<a href="${unsubscribe}" style="color:#6f6a61;text-decoration:underline;">${labels.unsubscribe}</a>
</td></tr>
</table>
</td></tr>
</table>
</body>
</html>`;

  const text = [
    subject,
    "",
    content.message.trim(),
    ...(ctaUrl && content.ctaLabel
      ? ["", `${content.ctaLabel}: ${ctaUrl}`]
      : []),
    "",
    "—",
    labels.footer,
    `${labels.unsubscribe}: ${options.unsubscribeUrl}`,
  ].join("\n");

  return { subject, html, text, language };
}
