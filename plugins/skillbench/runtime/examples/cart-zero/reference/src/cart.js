export function createCart(items) {
  return { items: items.map((item) => ({ ...item })) };
}

export function setQuantity(cart, id, quantity) {
  if (!Number.isInteger(quantity) || quantity < 0) {
    return false;
  }

  const item = cart.items.find((candidate) => candidate.id === id);
  if (!item) {
    return false;
  }

  item.quantity = quantity;
  return true;
}

export function getTotalCents(cart) {
  return cart.items.reduce(
    (total, item) => total + item.unitPriceCents * item.quantity,
    0,
  );
}
