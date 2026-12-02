import { useEffect, useState } from 'react';
import { Link, useParams } from 'react-router-dom';
import { ordersApi } from '../api';

export function OrderPage() {
  const { id = '' } = useParams();
  const [status, setStatus] = useState('');

  useEffect(() => {
    void ordersApi.get(id).then((r) => setStatus(r.data.status));
  }, [id]);

  async function cancel() {
    await ordersApi.cancel(id);
  }

  return (
    <div>
      <p>{status}</p>
      <button onClick={cancel}>Cancel order</button>
      <Link to="/checkout">Order again</Link>
    </div>
  );
}
