import { useNavigate } from 'react-router-dom';
import { ordersApi } from '../api';

export function CheckoutPage() {
  const navigate = useNavigate();

  async function submit(e: { preventDefault: () => void }) {
    e.preventDefault();
    const res = await ordersApi.create({ items: [] });
    navigate(`/orders/${res.data.id}`);
  }

  return (
    <form onSubmit={submit}>
      <button type="submit">Place order</button>
    </form>
  );
}
