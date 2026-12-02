import { createBrowserRouter, Route, RouterProvider, Routes } from 'react-router-dom';
import { AccountPage } from './pages/AccountPage';
import { CheckoutPage } from './pages/CheckoutPage';
import { OrderPage } from './pages/OrderPage';

// Route objects, with a nested path: /orders + :id
const router = createBrowserRouter([
  {
    path: '/orders',
    children: [{ path: ':id', element: <OrderPage /> }],
  },
  { path: '/checkout', element: <CheckoutPage /> },
  { path: '/account/*', element: <AccountRoutes /> },
]);

export function App() {
  return <RouterProvider router={router} />;
}

// JSX routes inside a component.
function AccountRoutes() {
  return (
    <Routes>
      <Route path="/account" element={<AccountPage />} />
    </Routes>
  );
}
