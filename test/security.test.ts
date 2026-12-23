import assert from "node:assert/strict";
import test from "node:test";
import {
  actionRequiresApproval,
  actionRequiresHandoff,
  isSensitiveField,
  redactUrl,
} from "../src/security.js";

test("protege acciones de pago final", () => {
  assert.equal(actionRequiresApproval({ text: "Pagar ahora" }), true);
  assert.equal(actionRequiresApproval({ text: "Confirm purchase" }), true);
  assert.equal(actionRequiresApproval({ text: "Seleccionar asientos" }), false);
  assert.equal(actionRequiresApproval({ text: "Comprar boletos" }), false);
});

test("devuelve el control antes del checkout", () => {
  assert.equal(actionRequiresHandoff({ text: "Proceder al pago" }), true);
  assert.equal(actionRequiresHandoff({ text: "Proceed to checkout" }), true);
  assert.equal(actionRequiresHandoff({ text: "Continuar" }), true);
  assert.equal(actionRequiresHandoff({ text: "Agregar al carrito" }), true);
  assert.equal(actionRequiresHandoff({ text: "Seleccionar zona" }), false);
});

test("bloquea campos financieros y de autenticación", () => {
  assert.equal(isSensitiveField({ autocomplete: "cc-number" }), true);
  assert.equal(isSensitiveField({ name: "cardNumber" }), true);
  assert.equal(isSensitiveField({ id: "verification-code" }), true);
  assert.equal(isSensitiveField({ name: "email" }), false);
});

test("oculta parámetros sensibles de URLs observadas", () => {
  assert.equal(
    redactUrl("https://example.com/checkout?session=abc&event=3274"),
    "https://example.com/checkout?session=%5Bredacted%5D&event=3274",
  );
});
