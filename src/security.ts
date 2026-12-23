const RISKY_ACTION =
  /\b(pay now|place order|complete (?:order|purchase)|confirm (?:order|purchase)|submit order|pagar ahora|finalizar compra|confirmar compra|realizar pedido)\b/i;

const CHECKOUT_ACTION =
  /\b(checkout|proceed to checkout|go to checkout|proceder al (?:checkout|pago)|continuar al pago|ir a pagar|continuar|agregar al carrito|add to cart)\b/i;

const SENSITIVE_AUTOCOMPLETE =
  /^(cc-|current-password|new-password|one-time-code)/i;

const SENSITIVE_NAME =
  /(card.?number|credit.?card|cvv|cvc|security.?code|password|contrase(?:ñ|n)a|otp|one.?time|verification.?code)/i;

export type ElementDescription = {
  text?: string;
  ariaLabel?: string;
  title?: string;
  value?: string;
  name?: string;
  id?: string;
  autocomplete?: string;
  type?: string;
};

export function actionRequiresApproval(element: ElementDescription): boolean {
  const description = [
    element.text,
    element.ariaLabel,
    element.title,
    element.value,
  ]
    .filter(Boolean)
    .join(" ");
  return RISKY_ACTION.test(description);
}

export function actionRequiresHandoff(element: ElementDescription): boolean {
  const description = [
    element.text,
    element.ariaLabel,
    element.title,
    element.value,
  ]
    .filter(Boolean)
    .join(" ");
  return CHECKOUT_ACTION.test(description);
}

export function isSensitiveField(element: ElementDescription): boolean {
  if (element.autocomplete && SENSITIVE_AUTOCOMPLETE.test(element.autocomplete)) {
    return true;
  }

  const identity = [element.name, element.id, element.ariaLabel]
    .filter(Boolean)
    .join(" ");
  return SENSITIVE_NAME.test(identity);
}

export function redactUrl(rawUrl: string): string {
  try {
    const url = new URL(rawUrl);
    for (const key of [...url.searchParams.keys()]) {
      if (/token|secret|session|auth|code|key|payment/i.test(key)) {
        url.searchParams.set(key, "[redacted]");
      }
    }
    return url.toString();
  } catch {
    return rawUrl;
  }
}
