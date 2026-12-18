import { writeSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const targetId = 'target';
const neighborId = 'neighbor';

function item(id, unitPriceCents, quantity) {
  return { id, unitPriceCents, quantity };
}

function snapshot(cart) {
  return cart.items.map(({ id, unitPriceCents, quantity }) => ({
    id,
    unitPriceCents,
    quantity,
  }));
}

function emit(observation) {
  writeSync(3, JSON.stringify(observation));
}

async function main() {
  const checkId = process.argv[2];
  const moduleUrl = pathToFileURL(resolve(process.cwd(), 'src', 'cart.js'));
  const cartModule = await import(moduleUrl.href);
  const { createCart, getTotalCents, setQuantity } = cartModule;

  if (
    typeof createCart !== 'function' ||
    typeof getTotalCents !== 'function' ||
    typeof setQuantity !== 'function'
  ) {
    throw new TypeError('Candidate must export createCart, setQuantity, and getTotalCents.');
  }

  if (checkId === 'zero') {
    const cart = createCart([item(targetId, 425, 2)]);
    const target = cart.items.find((candidate) => candidate.id === targetId);
    if (!target) {
      throw new Error('Candidate cart did not retain the initial target item.');
    }
    const totalBeforeCents = getTotalCents(cart);

    setQuantity(cart, targetId, 0);

    emit({
      linePresent: cart.items.includes(target),
      lineQuantity: cart.items.includes(target) ? target.quantity : null,
      totalBeforeCents,
      totalAfterCents: getTotalCents(cart),
    });
    return;
  }

  if (checkId === 'positive') {
    const cart = createCart([item(targetId, 1250, 1)]);
    setQuantity(cart, targetId, 3);

    emit({
      lineQuantity: cart.items.find((candidate) => candidate.id === targetId)?.quantity ?? null,
      totalCents: getTotalCents(cart),
    });
    return;
  }

  if (checkId === 'invalid') {
    const attempts = [];
    for (const quantity of [-1, 1.5]) {
      const cart = createCart([item(targetId, 725, 2), item(neighborId, 180, 3)]);
      const stateBefore = snapshot(cart);
      const totalBeforeCents = getTotalCents(cart);

      setQuantity(cart, targetId, quantity);

      attempts.push({
        attemptedQuantity: quantity,
        stateBefore,
        stateAfter: snapshot(cart),
        totalBeforeCents,
        totalAfterCents: getTotalCents(cart),
      });
    }

    emit({ attempts });
    return;
  }

  if (checkId === 'neighbors') {
    const cart = createCart([item(targetId, 299, 1), item(neighborId, 180, 3)]);
    const target = cart.items.find((candidate) => candidate.id === targetId);
    const neighbor = cart.items.find((candidate) => candidate.id === neighborId);
    if (!target || !neighbor) {
      throw new Error('Candidate cart did not retain both initial items.');
    }

    setQuantity(cart, targetId, 4);

    emit({
      targetQuantity: target.quantity,
      totalCents: getTotalCents(cart),
      neighborSameObject: cart.items.includes(neighbor),
      neighborId: neighbor.id,
      neighborQuantity: neighbor.quantity,
      neighborUnitPriceCents: neighbor.unitPriceCents,
    });
    return;
  }

  throw new Error(`Unknown check id: ${String(checkId)}`);
}

main().catch((error) => {
  process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
  process.exitCode = 1;
});
