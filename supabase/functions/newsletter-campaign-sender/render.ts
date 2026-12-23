import { publicImageUrl } from "../order-email-worker/product-images.ts";

export type CampaignKind =
  | "new_collection"
  | "new_products"
  | "discount"
  | "announcement";

export interface CampaignProduct {
  id: string;
  name: string;
  slug: string | null;
  imageUrl: string | null;
  price: number;
  salePrice: number | null;
}

export interface CampaignDiscount {
  code: string;
  type: string;
  value: number | null;
  minimumOrderAmount: number | null;
  endDate: string | null;
}

export interface CampaignPayload {
  id: string;
  kind: CampaignKind;
  status: "draft" | "sending" | "sent";
  subject: string;
  headline: string;
  message: string;
  imageUrl: string | null;
  ctaLabel: string | null;
  ctaUrl: string | null;
  discount: CampaignDiscount | null;
  products: CampaignProduct[];
}

export interface RenderedEmail {
  subject: string;
  html: string;
  text: string;
}

const KIND_LABEL: Record<CampaignKind, string> = {
  new_collection: "NEW COLLECTION",
  new_products: "NEW ARRIVALS",
  discount: "SPECIAL OFFER",
  announcement: "NESTORA NEWS",
};

const escapeHtml = (value: string): string =>
  value.replace(/[&<>"']/g, (char) =>
    ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
      char
    ]!
  );

const money = (value: number): string =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
    .format(value);

export function discountLabel(discount: CampaignDiscount): string {
  const value = Number(discount.value ?? 0);
  switch (discount.type) {
    case "percentage":
      return `${value}% OFF`;
    case "fixed_amount":
      return `${money(value)} OFF`;
    case "free_shipping":
      return "FREE SHIPPING";
    case "free_gift":
      return "FREE GIFT";
    default:
      return "SPECIAL OFFER";
  }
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

function productUrl(product: CampaignProduct, origin: string): string {
  const identifier = encodeURIComponent(product.slug || product.id);
  return `${origin}/shop/products/${identifier}`;
}

function formatDate(value: string | null): string | null {
  if (!value) return null;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date.toLocaleDateString("en-US", {
    month: "long",
    day: "numeric",
    year: "numeric",
  });
}

export function renderCampaign(
  campaign: CampaignPayload,
  options: {
    origin: string;
    projectUrl: string;
    unsubscribeUrl: string;
    test?: boolean;
  },
): RenderedEmail {
  const { origin, projectUrl, unsubscribeUrl } = options;
  const subject = `${options.test ? "[TEST] " : ""}${
    campaign.subject.replace(/[\r\n]+/g, " ").trim()
  }`;
  const heroImage = publicImageUrl(campaign.imageUrl, origin, projectUrl);
  const cta = safeLink(campaign.ctaUrl, origin);
  const ctaLabel = campaign.ctaLabel?.trim() || "Shop now";
  const paragraphs = campaign.message.trim().split(/\n{2,}/).map((block) =>
    `<p style="margin:0 0 16px;font-size:15px;line-height:1.7;color:#4a5246;">${
      escapeHtml(block).replace(/\n/g, "<br>")
    }</p>`
  ).join("");

  const discount = campaign.discount;
  const discountExpiry = discount ? formatDate(discount.endDate) : null;
  const discountHtml = discount
    ? `<tr><td style="padding:8px 32px 24px;">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="border:2px dashed #6B7D5E;border-radius:16px;background:#f4f7f1;">
          <tr><td align="center" style="padding:20px;">
            <div style="font-size:13px;font-weight:800;letter-spacing:2px;color:#6B7D5E;">${
      escapeHtml(discountLabel(discount))
    }</div>
            <div style="margin-top:8px;font-size:12px;color:#79736b;">Use code at checkout</div>
            <div style="margin-top:6px;font-size:26px;font-weight:900;letter-spacing:3px;color:#1f2a1f;font-family:'Courier New',monospace;">${
      escapeHtml(discount.code)
    }</div>
            ${
      discount.minimumOrderAmount
        ? `<div style="margin-top:8px;font-size:12px;color:#79736b;">On orders over ${
          money(Number(discount.minimumOrderAmount))
        }</div>`
        : ""
    }
            ${
      discountExpiry
        ? `<div style="margin-top:4px;font-size:12px;color:#79736b;">Valid until ${
          escapeHtml(discountExpiry)
        }</div>`
        : ""
    }
          </td></tr>
        </table>
      </td></tr>`
    : "";

  const productCells = campaign.products.map((product) => {
    const image = publicImageUrl(product.imageUrl, origin, projectUrl);
    const onSale = product.salePrice !== null &&
      Number(product.salePrice) < Number(product.price);
    const price = onSale
      ? `<span style="color:#b4553f;font-weight:800;">${
        money(Number(product.salePrice))
      }</span> <span style="color:#a39d94;text-decoration:line-through;font-size:12px;">${
        money(Number(product.price))
      }</span>`
      : `<span style="color:#1f2a1f;font-weight:800;">${
        money(Number(product.price))
      }</span>`;
    return `<td width="50%" valign="top" style="padding:8px;">
      <a href="${
      escapeHtml(productUrl(product, origin))
    }" style="text-decoration:none;display:block;border:1px solid #e8dccf;border-radius:14px;overflow:hidden;background:#ffffff;">
        ${
      image
        ? `<img src="${
          escapeHtml(image)
        }" alt="" width="100%" style="display:block;width:100%;height:auto;max-height:220px;object-fit:cover;background:#faf8f5;">`
        : ""
    }
        <div style="padding:12px;">
          <div style="font-size:14px;font-weight:700;color:#1f2a1f;line-height:1.4;">${
      escapeHtml(product.name)
    }</div>
          <div style="margin-top:6px;font-size:14px;">${price}</div>
        </div>
      </a>
    </td>`;
  });
  const productRows: string[] = [];
  for (let index = 0; index < productCells.length; index += 2) {
    productRows.push(
      `<tr>${productCells[index]}${
        productCells[index + 1] ?? '<td width="50%"></td>'
      }</tr>`,
    );
  }
  const productsHtml = productRows.length
    ? `<tr><td style="padding:0 24px 16px;"><table role="presentation" width="100%" cellpadding="0" cellspacing="0">${
      productRows.join("")
    }</table></td></tr>`
    : "";

  const ctaHtml = cta
    ? `<tr><td align="center" style="padding:8px 32px 32px;">
        <a href="${
      escapeHtml(cta)
    }" style="display:inline-block;padding:14px 32px;border-radius:12px;background:#6B7D5E;color:#ffffff;font-weight:800;font-size:15px;text-decoration:none;">${
      escapeHtml(ctaLabel)
    }</a>
      </td></tr>`
    : "";

  const html = `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${
    escapeHtml(subject)
  }</title></head>
<body style="margin:0;padding:0;background:#faf8f5;font-family:Arial,Helvetica,sans-serif;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#faf8f5;">
<tr><td align="center" style="padding:24px 12px;">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:600px;background:#ffffff;border-radius:20px;overflow:hidden;border:1px solid #e8dccf;">
  <tr><td align="center" style="padding:24px 32px;background:#1f2a1f;">
    <a href="${
    escapeHtml(origin)
  }/shop" style="color:#faf8f5;font-size:22px;font-weight:900;letter-spacing:4px;text-decoration:none;">NESTORA HOME</a>
  </td></tr>
  ${
    heroImage
      ? `<tr><td><img src="${
        escapeHtml(heroImage)
      }" alt="" width="600" style="display:block;width:100%;height:auto;"></td></tr>`
      : ""
  }
  <tr><td style="padding:32px 32px 8px;">
    <div style="font-size:12px;font-weight:800;letter-spacing:2px;color:#718369;">${
    KIND_LABEL[campaign.kind] ?? KIND_LABEL.announcement
  }</div>
    <h1 style="margin:10px 0 18px;font-size:28px;line-height:1.25;color:#1f2a1f;">${
    escapeHtml(campaign.headline)
  }</h1>
    ${paragraphs}
  </td></tr>
  ${discountHtml}
  ${productsHtml}
  ${ctaHtml}
  <tr><td style="padding:24px 32px;background:#f4efe8;font-size:12px;line-height:1.6;color:#79736b;text-align:center;">
    You are receiving this email because you subscribed to Nestora Home updates.<br>
    <a href="${
    escapeHtml(unsubscribeUrl)
  }" style="color:#6B7D5E;font-weight:700;">Unsubscribe</a>
  </td></tr>
</table>
</td></tr>
</table>
</body></html>`;

  const textParts = [
    KIND_LABEL[campaign.kind] ?? KIND_LABEL.announcement,
    "",
    campaign.headline,
    "",
    campaign.message.trim(),
  ];
  if (discount) {
    textParts.push(
      "",
      `${discountLabel(discount)} with code: ${discount.code}${
        discountExpiry ? ` (valid until ${discountExpiry})` : ""
      }`,
    );
  }
  for (const product of campaign.products) {
    const price = product.salePrice !== null &&
        Number(product.salePrice) < Number(product.price)
      ? money(Number(product.salePrice))
      : money(Number(product.price));
    textParts.push("", `${product.name} - ${price}`, productUrl(product, origin));
  }
  if (cta) textParts.push("", `${ctaLabel}: ${cta}`);
  textParts.push("", "---", `Unsubscribe: ${unsubscribeUrl}`);

  return { subject, html, text: textParts.join("\n") };
}
