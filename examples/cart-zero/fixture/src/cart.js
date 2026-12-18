export function createCart(items) {
  return { items: items.map((item) => ({ ...item })) };
}

export function setQuantity(cart, id, quantity) {
  if (!Number.isInteger(quantity) || quantity < 0) {
    return false;
  }

  const index = cart.items.findIndex((item) => item.id === id);
  if (index === -1) {
    return false;
  }

  if (quantity === 0) {
    cart.items.splice(index, 1);
    return true;
  }

  cart.items[index].quantity = quantity;
  return true;
}

export function getTotalCents(cart) {
  return cart.items.reduce(
    (total, item) => total + item.unitPriceCents * item.quantity,
    0,
  );
}
