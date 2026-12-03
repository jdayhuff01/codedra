import { useEffect, useReducer } from 'react';
import { onEvent, request } from './rpc';
import { reducer } from './reducer';

function t(key: string) {
  return key;
}

export function ItemsPage() {
  const [state, dispatch] = useReducer(reducer, { items: [] as string[] });
  useEffect(() => {
    request('items.list');
    return onEvent('items.changed', (items) => dispatch({ type: 'items.loaded', items: items as string[] }));
  }, []);
  // Look-alikes: a reducer action, a translation key and a message to the page's parent frame.
  const add = (item: string) => {
    dispatch({ type: 'items.save', item });
    request('items.save', item);
  };
  window.parent.postMessage({ type: 'items.list' }, '*');
  return (
    <div>
      <h1>{t('items.title')}</h1>
      {state.items.map((i) => (
        <p key={i}>{i}</p>
      ))}
      <button onClick={() => add('new')}>Add item</button>
      <button onClick={() => request('items.typo')}>Broken</button>
    </div>
  );
}
