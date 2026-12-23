import assert from "node:assert/strict";
import test from "node:test";
import { chooseSeats, type SeatCandidate } from "../src/browser-session.js";

function seat(row: string, number: number): SeatCandidate {
  return {
    seatId: number,
    section: "Z-123",
    row,
    number: String(number),
    available: true,
  };
}

test("selecciona cualquier cantidad sin exigir continuidad", () => {
  const selected = chooseSeats([seat("C", 1), seat("C", 3), seat("C", 8)], 2, false);
  assert.deepEqual(
    selected.map((candidate) => candidate.number),
    ["1", "3"],
  );
});

test("selecciona una secuencia contigua dentro de la misma fila", () => {
  const selected = chooseSeats(
    [seat("C", 1), seat("C", 3), seat("C", 4), seat("C", 5), seat("D", 6)],
    3,
    true,
  );
  assert.deepEqual(
    selected.map((candidate) => candidate.number),
    ["3", "4", "5"],
  );
});

test("no mezcla filas para cumplir una solicitud contigua", () => {
  const selected = chooseSeats(
    [seat("C", 1), seat("C", 2), seat("D", 3), seat("D", 4)],
    3,
    true,
  );
  assert.deepEqual(selected, []);
});

test("encuentra 2, 3 o más asientos cercanos sin exigir continuidad exacta", () => {
  const candidates = [
    seat("C", 1),
    seat("C", 3),
    seat("C", 5),
    seat("C", 9),
    seat("C", 10),
  ];
  assert.deepEqual(
    chooseSeats(candidates, 3, false, 2).map((candidate) => candidate.number),
    ["1", "3", "5"],
  );
  assert.deepEqual(
    chooseSeats(candidates, 2, false, 1).map((candidate) => candidate.number),
    ["9", "10"],
  );
});

test("elige el grupo más compacto entre varias filas", () => {
  const candidates = [
    seat("C", 1),
    seat("C", 3),
    seat("C", 8),
    seat("D", 4),
    seat("D", 5),
    seat("D", 6),
  ];
  assert.deepEqual(
    chooseSeats(candidates, 3, false, 2).map((candidate) => `${candidate.row}${candidate.number}`),
    ["D4", "D5", "D6"],
  );
});

test("ignora asientos inválidos y no inventa continuidad alfanumérica", () => {
  const invalid: SeatCandidate = { ...seat("C", 1), number: "A", row: "" };
  const selected = chooseSeats([invalid, seat("C", 10), seat("C", 12)], 2, true);
  assert.deepEqual(selected, []);
});

test("rechaza cantidades imposibles aunque haya asientos sueltos", () => {
  const selected = chooseSeats(
    [seat("C", 1), seat("C", 4), seat("C", 9), seat("D", 2), seat("D", 8)],
    3,
    false,
    2,
  );
  assert.deepEqual(selected, []);
});
