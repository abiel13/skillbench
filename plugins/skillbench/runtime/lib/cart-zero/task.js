export const cartZeroTask = {
    id: 'cart-zero',
    allowedOutputPaths: ['src/cart.js'],
    checkIds: ['zero', 'positive', 'invalid', 'neighbors'],
    timeoutMs: 300_000,
    prompt: `In src/cart.js, update quantity handling for an existing cart item.

- Setting quantity to zero keeps the same item line in the cart with quantity zero and updates the total.
- A positive integer updates that item's quantity and the total.
- Negative and fractional quantities leave every item and the total unchanged.
- Updating one item preserves the identity, quantity, and unit price of neighboring items.

Change only src/cart.js. Do not add or change other files.
`,
};
