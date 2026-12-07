// The names the engine uses in stories, emails, pages and the connector. Set once at
// startup from the config (PRODUCT_NAME, PRODUCT_SHORT_NAME, OPERATOR_NAME); the defaults
// are neutral so a fresh install carries no one else's name.
export const brand = {
  product: 'Agentic System', // "Agentic System builds and ships software from stories"
  short: 'Agentic System', // email subject tag for the owner's notifications
  operator: 'Agentic System', // who runs it: "Ask <operator> to create one", "<operator> admin"
}

export function setBrand(b: { product?: string; short?: string; operator?: string }) {
  if (b.product) brand.product = b.product
  brand.short = b.short || brand.product
  brand.operator = b.operator || brand.product
}
