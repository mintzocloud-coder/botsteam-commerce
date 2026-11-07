// @botsteam-commerce/storefront — legal, FAQ, contact and
// privacy screens.
//
// These pages are the OWNER's words, never invented text: a
// store's terms, privacy policy, returns policy and FAQ are
// published pages (P2-02) the owner writes. The storefront only
// links what the owner actually published — no dead links, and
// no generic legal text pretending to be the store's policy.
// (The owner wizard in P2-09 will offer to draft them from
// templates; the owner approves every word.)
//
// The contact form is the one interactive piece: a guest's
// message is stored in the inbox (P1-05) with provider
// 'contact-form' — durable, org-scoped, idempotent by
// message_id. The owner reads it from the admin side (P2-09)
// or the API. No email is sent in v1.

export const STANDARD_PAGES = [
  { slug: "terms", label: "Terms" },
  { slug: "privacy", label: "Privacy" },
  { slug: "returns", label: "Returns" },
  { slug: "faq", label: "FAQ" },
  { slug: "contact", label: "Contact" },
];

/** The standard pages this store has actually published, in footer order. */
export async function getLegalPages(client, storeId) {
  const { rows } = await client.query(
    "SELECT slug, title FROM pages WHERE store_id = $1 AND status = 'published' AND slug = ANY($2)",
    [storeId, STANDARD_PAGES.map((p) => p.slug)],
  );
  const bySlug = new Map(rows.map((r) => [r.slug, r]));
  return STANDARD_PAGES.filter((p) => bySlug.has(p.slug)).map((p) => ({
    href: p.slug === "contact" ? "/contact" : `/p/${p.slug}`,
    label: bySlug.get(p.slug).title,
  }));
}

/** Validate the contact form. Returns { ok, values, errors }. */
export function validateContactForm(form) {
  const values = {
    name: (form.get("name") ?? "").trim(),
    email: (form.get("email") ?? "").trim().toLowerCase(),
    message: (form.get("message") ?? "").trim(),
  };
  const errors = [];
  if (values.name.length < 1 || values.name.length > 200) errors.push("Name is required (up to 200 characters).");
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(values.email) || values.email.length > 320) errors.push("A valid email address is required.");
  if (values.message.length < 1 || values.message.length > 5000) errors.push("Message is required (up to 5000 characters).");
  return { ok: errors.length === 0, values, errors };
}

/** Store a contact message in the inbox (idempotent by message_id). */
export async function submitContact(client, orgId, values, messageId) {
  const { rows: [row] } = await client.query(
    `INSERT INTO inbox_messages (org_id, provider, message_id, event_type, payload)
     VALUES ($1, 'contact-form', $2, 'contact', $3::jsonb)
     ON CONFLICT (org_id, provider, message_id) DO NOTHING
     RETURNING id`,
    [orgId, messageId, JSON.stringify({ name: values.name, email: values.email, message: values.message })],
  );
  return row ?? null;
}
