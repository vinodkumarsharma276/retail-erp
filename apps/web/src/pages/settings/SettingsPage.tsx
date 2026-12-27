import { NavLink, Outlet, Navigate, useLocation } from 'react-router-dom';
import { FileText, FolderTree, Shield, Store } from 'lucide-react';
import { cn } from '../../lib/utils';
import { useCanCheck } from '../../hooks/usePermission';

const settingsNavItems = [
  {
    to: '/settings/forms',
    label: 'Form Builder',
    icon: FileText,
    description: 'Configure dynamic form fields',
    perms: ['forms.view'],
  },
  {
    to: '/settings/categories',
    label: 'Category Manager',
    icon: FolderTree,
    description: 'Manage product categories & attributes',
    perms: ['categories.list'],
  },
  {
    to: '/settings/roles',
    label: 'Roles & Users',
    icon: Shield,
    description: 'Manage roles, permissions, and user assignments',
    perms: ['roles.list', 'users.list'],
  },
  {
    to: '/settings/shops',
    label: 'Shops',
    icon: Store,
    description: 'Edit shop details',
    perms: ['shops.edit'],
  },
];

export function SettingsPage() {
  const location = useLocation();
  const can = useCanCheck();
  const visibleItems = settingsNavItems.filter((it) => it.perms.some(can));

  // If at /settings exactly, redirect to first available child
  if (location.pathname === '/settings') {
    const first = visibleItems[0]?.to ?? '/settings/forms';
    return <Navigate to={first} replace />;
  }

  return (
    <div>
      {/* Page header */}
      <div className="mb-6">
        <h1 className="text-display">Settings</h1>
        <p className="text-sm text-muted-foreground mt-1">
          Configure forms, categories, people and shops.
        </p>
      </div>

      {/* Tab navigation */}
      <div className="flex items-center gap-1 border-b mb-6">
        {visibleItems.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            className={({ isActive }) =>
              cn(
                'flex items-center gap-2 px-4 py-2.5 text-sm font-medium border-b-2 -mb-px transition-colors',
                isActive
                  ? 'border-primary text-primary'
                  : 'border-transparent text-muted-foreground hover:text-foreground hover:border-muted-foreground/30',
              )
            }
          >
            <item.icon className="h-4 w-4" />
            {item.label}
          </NavLink>
        ))}
      </div>

      {/* Sub-page content */}
      <Outlet />
    </div>
  );
}
