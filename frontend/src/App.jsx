import React, { Suspense, lazy } from 'react';
import { BrowserRouter, Routes, Route, Navigate } from 'react-router-dom';
import { Toaster } from 'sonner';
import PublicDashboard from './PublicDashboard';
import { ADMIN_ENABLED } from './api';

const Login = lazy(() => import('./components/admin/Login'));
const AdminDashboard = lazy(() => import('./components/admin/AdminDashboard'));

function App() {
  return (
    <>
      <Toaster position="bottom-center" richColors containerAriaLabel="Avisos" />
      <BrowserRouter>
        <Suspense fallback={null}>
          <Routes>
            <Route path="/" element={<PublicDashboard />} />
            {/* Rutas del admin solo si el build lo habilita; si no, caen en "*" */}
            {ADMIN_ENABLED && (
              <>
                <Route path="/admin" element={<Login />} />
                <Route path="/admin/login" element={<Login />} />
                <Route path="/admin/dashboard" element={<AdminDashboard />} />
              </>
            )}
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </Suspense>
      </BrowserRouter>
    </>
  );
}

export default App;
