import { lazy, Suspense } from "react";
import { Navigate, Outlet, Route, Routes } from "react-router-dom";
import Layout from "./components/Layout";
import { Spinner } from "./components/ui";
import { useAuth } from "./lib/auth";
import Login from "./pages/Login";
import PublicLayout from "./pages/public/PublicLayout";
import Landing from "./pages/public/Landing";
import Ankauf from "./pages/public/Ankauf";
import Boerse from "./pages/public/Board";
import { Datenschutz, Impressum } from "./pages/public/Legal";

const Dashboard = lazy(() => import("./pages/Dashboard"));
const Auswertungen = lazy(() => import("./pages/Auswertungen"));
const FahrzeugDetail = lazy(() => import("./pages/FahrzeugDetail"));
const Fahrzeuge = lazy(() => import("./pages/Fahrzeuge"));
const Kalender = lazy(() => import("./pages/Kalender"));
const Kunden = lazy(() => import("./pages/Kunden"));
const Kundendetail = lazy(() => import("./pages/Kundendetail"));
const Posteingang = lazy(() => import("./pages/Posteingang"));
const Profile = lazy(() => import("./pages/Profile"));
const Settings = lazy(() => import("./pages/Settings"));
const Users = lazy(() => import("./pages/Users"));
const SchnellAnlage = lazy(() => import("./pages/SchnellAnlage"));

function Protected() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="grid min-h-screen place-items-center">
        <Spinner label="Sitzung wird geprüft …" />
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace />;
  return <Layout />;
}

// Startseite: eingeloggt → Dashboard im internen Layout (mit Sidebar),
// sonst → öffentliches Landing.
function HomeRoute() {
  const { user, loading } = useAuth();
  if (loading) {
    return (
      <div className="grid min-h-screen place-items-center">
        <Spinner label="Sitzung wird geprüft …" />
      </div>
    );
  }
  return user ? <Layout><Dashboard /></Layout> : <PublicLayout><Landing /></PublicLayout>;
}

function PublicShell() {
  return (
    <PublicLayout>
      <Outlet />
    </PublicLayout>
  );
}

export default function App() {
  return (
    <Suspense fallback={<div className="grid min-h-screen place-items-center"><Spinner label="Seite wird geladen …" /></div>}>
      <Routes>
      <Route path="/login" element={<Login />} />
      <Route path="/" element={<HomeRoute />} />
      <Route element={<PublicShell />}>
        <Route path="ankauf" element={<Ankauf />} />
        <Route path="boerse" element={<Boerse />} />
        <Route path="impressum" element={<Impressum />} />
        <Route path="datenschutz" element={<Datenschutz />} />
      </Route>
      <Route element={<Protected />}>
        <Route path="schnell" element={<SchnellAnlage />} />
        <Route path="posteingang" element={<Posteingang />} />
        <Route path="fahrzeuge" element={<Fahrzeuge />} />
        <Route path="fahrzeuge/:id" element={<FahrzeugDetail />} />
        <Route path="kunden" element={<Kunden />} />
        <Route path="kunden/:id" element={<Kundendetail />} />
        <Route path="kalender" element={<Kalender />} />
        <Route path="auswertungen" element={<Auswertungen />} />
        <Route path="users" element={<Users />} />
        <Route path="settings" element={<Settings />} />
        <Route path="profile" element={<Profile />} />
      </Route>
      <Route path="*" element={<Navigate to="/" replace />} />
      </Routes>
    </Suspense>
  );
}
