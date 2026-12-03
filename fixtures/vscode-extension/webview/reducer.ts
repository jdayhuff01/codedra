// A reducer: `case 'items.save'` here is state inside the panel, not a message handler.
export function reducer(state: { items: string[] }, action: { type: string; item?: string; items?: string[] }) {
  switch (action.type) {
    case 'items.save':
      return { items: [...state.items, action.item ?? ''] };
    case 'items.loaded':
      return { items: action.items ?? [] };
    default:
      return state;
  }
}
