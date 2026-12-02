import { useEffect, useState } from 'react';
import { me } from '../api';

export function AccountPage() {
  const [name, setName] = useState('');

  useEffect(() => {
    void me().then((r) => setName(r.data.name));
  }, []);

  return <h1>{name}</h1>;
}
