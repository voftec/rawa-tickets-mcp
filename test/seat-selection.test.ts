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
