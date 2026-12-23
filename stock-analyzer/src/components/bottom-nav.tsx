import { useContext, useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from 'react';
import { useLocation } from 'wouter';
import {
  BarChart3,
  Bell,
  BookOpen,
  Bot,
  BriefcaseBusiness,
  CandlestickChart,
  Home,
  Layers3,
  Newspaper,
  Power,
  Search,
  Settings,
  Star,
  TrendingUp,
  PieChart,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { cn } from '@/lib/utils';
import { useAuth } from '@/lib/auth';
import { DesktopSidebarMountedContext } from '@/lib/desktop-shell-context';
import { interceptSettingsHref } from '@/lib/settings-modal';
import {
  MOBILE_NAVIGATION,
  cleanAppPath,
  mobileTabMatches,
  navigationMenuItemIsUserVisible,
  navigationMenuItemMatches,
  resolveAppRoutePresentation,
  type MobileTabIconId,
  type MobileTabId,
  type NavigationIconId,
  type NavigationMenuItem,
} from '@/lib/app-navigation';

export const NAVIGATION_ICONS: Record<NavigationIconId, LucideIcon> = {
  home: Home,
  assets: TrendingUp,
  technical: Search,
  information: Newspaper,
  settings: Settings,
  search: Search,
  ranking: BarChart3,
  themes: Layers3,
  watchlist: Star,
  alerts: Bell,
  chart: CandlestickChart,
  power: Power,
  learn: BookOpen,
  market: BarChart3,
  chat: Bot,
  portfolio: BriefcaseBusiness,
};

const MOBILE_TAB_ICONS: Record<MobileTabIconId, LucideIcon> = {
  home: Home,
  assets: BarChart3,
  search: Search,
  power: Zap,
  portfolio: PieChart,
};

function menuPlacement(groupId: MobileTabId) {
  if (groupId === 'home' || groupId === 'assets') return 'left-0 right-auto translate-x-0';
  if (groupId === 'auto-trading' || groupId === 'wealth') return 'left-auto right-0 translate-x-0';
  return 'left-1/2 right-auto -translate-x-1/2';
}

/**
 * Mobile/tablet tab bar (<1200px). Pages render it at their bottom edge; on
 * desktop the AppShell sidebar takes over and this bar renders nothing (its
 * document title effect keeps running), so only one primary <nav> exists.
 */

export function BottomNav() {
  const [location, navigate] = useLocation();
  const auth = useAuth();
  const path = cleanAppPath(location);
  const presentation = resolveAppRoutePresentation(location);
  const [openMenu, setOpenMenu] = useState<MobileTabId | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRefs = useRef<Partial<Record<MobileTabId, HTMLButtonElement | null>>>({});
  const menuItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const desktopSidebarMounted = useContext(DesktopSidebarMountedContext);
  const visibleGroups = MOBILE_NAVIGATION.filter((item) => !item.capability || auth.can(item.capability));

  useEffect(() => {
    setOpenMenu(null);
    menuItemRefs.current = [];
  }, [location]);

  useEffect(() => {
    if (!presentation?.title) return;
    document.title = `${presentation.title} · Trading AI`;
  }, [presentation?.title]);

  useEffect(() => {
    function closeAndRestoreFocus(groupId: MobileTabId | null = openMenu) {
      if (!groupId) return;
      const trigger = triggerRefs.current[groupId];
      setOpenMenu(null);
      menuItemRefs.current = [];
      window.requestAnimationFrame(() => trigger?.focus());
    }

    function handlePointerDown(event: PointerEvent) {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) {
        closeAndRestoreFocus();
      }
    }

    function handleKeyDown(event: KeyboardEvent) {
      if (event.key === 'Escape' && openMenu) {
        event.preventDefault();
        closeAndRestoreFocus();
      }
    }

    document.addEventListener('pointerdown', handlePointerDown);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [openMenu]);

  function moveTo(href: string) {
    setOpenMenu(null);
    menuItemRefs.current = [];
    if (interceptSettingsHref(href)) return;
    navigate(href);
  }

  function focusMenuItem(index: number) {
    window.requestAnimationFrame(() => menuItemRefs.current[index]?.focus());
  }

  function openGroupMenu(groupId: MobileTabId, focusIndex = 0) {
    menuItemRefs.current = [];
    setOpenMenu(groupId);
    focusMenuItem(focusIndex);
  }

  function closeGroupMenu(groupId: MobileTabId) {
    const trigger = triggerRefs.current[groupId];
    setOpenMenu(null);
    menuItemRefs.current = [];
    window.requestAnimationFrame(() => trigger?.focus());
  }

  function handleTriggerKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    groupId: MobileTabId,
    itemCount: number,
    isOpen: boolean,
  ) {
    // Space produces a native click on keyup. Async menu-item focus can
    // steal focus between keydown/keyup, leaving the expanded menu stuck.
    // While open, handle keyboard close on keydown and suppress native click.
    if (isOpen && (event.key === ' ' || event.key === 'Spacebar' || event.key === 'Enter')) {
      event.preventDefault();
      closeGroupMenu(groupId);
      return;
    }
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      openGroupMenu(groupId, 0);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      openGroupMenu(groupId, Math.max(0, itemCount - 1));
    }
  }

  function handleMenuKeyDown(
    event: ReactKeyboardEvent<HTMLButtonElement>,
    index: number,
    itemCount: number,
    groupId: MobileTabId,
  ) {
    let targetIndex: number | null = null;
    if (event.key === 'ArrowDown') targetIndex = (index + 1) % itemCount;
    if (event.key === 'ArrowUp') targetIndex = (index - 1 + itemCount) % itemCount;
    if (event.key === 'Home') targetIndex = 0;
    if (event.key === 'End') targetIndex = itemCount - 1;
    if (event.key === 'Tab') {
      targetIndex = event.shiftKey
        ? (index - 1 + itemCount) % itemCount
        : (index + 1) % itemCount;
    }
    if (event.key === 'Escape') {
      event.preventDefault();
      closeGroupMenu(groupId);
      return;
    }
    if (targetIndex != null) {
      event.preventDefault();
      menuItemRefs.current[targetIndex]?.focus();
    }
  }

  if (desktopSidebarMounted) return null;

  return (
    <nav
      aria-label="주요 메뉴"
      data-route-title={presentation?.title ?? undefined}
      data-breadcrumb={presentation?.breadcrumb.join(' / ') ?? undefined}
      data-mobile-tab-bar="true"
      className="relative z-40 w-full shrink-0 border-t border-card-border bg-sidebar px-1 pb-[env(safe-area-inset-bottom)] pt-1"
    >
      {presentation?.breadcrumb.length ? (
        <ol aria-label="현재 위치" className="sr-only">
          {presentation.breadcrumb.map((item, index) => (
            <li key={`${item}-${index}`} aria-current={index === presentation.breadcrumb.length - 1 ? 'page' : undefined}>
              {item}
            </li>
          ))}
        </ol>
      ) : null}
      <div
        className="mx-auto grid max-w-md gap-0.5"
        style={{ gridTemplateColumns: `repeat(${Math.max(visibleGroups.length, 1)}, minmax(0, 1fr))` }}
      >
        {visibleGroups.map((group) => {
          const active = mobileTabMatches(group, path);
          const Icon = MOBILE_TAB_ICONS[group.icon];
          const visibleMenuItems = (group.menu ?? []).filter(
            (item) => (!item.capability || auth.can(item.capability))
              && navigationMenuItemIsUserVisible(item),
          );
          const hasMenu = visibleMenuItems.length > 0;

          if (hasMenu) {
            const menuOpen = openMenu === group.id;
            const menuId = `bottom-nav-${group.id}-menu`;
            return (
              <div key={group.id} ref={menuOpen ? menuRef : undefined} className="relative min-w-0">
                {menuOpen && (
                  <div
                    id={menuId}
                    role="menu"
                    aria-label={`${group.label} 메뉴`}
                    aria-orientation="vertical"
                    className={cn(
                      'absolute bottom-full z-50 mb-3 max-h-[min(70dvh,32rem)] w-52 max-w-[calc(100vw-0.75rem)] overflow-y-auto rounded-xl border border-card-border bg-popover p-1.5 shadow-2xl',
                      menuPlacement(group.id),
                    )}
                  >
                    {visibleMenuItems.map((menuItem: NavigationMenuItem, index) => {
                      const MenuIcon = NAVIGATION_ICONS[menuItem.icon];
                      const menuActive = navigationMenuItemMatches(menuItem, path);
                      return (
                        <button
                          key={menuItem.id}
                          ref={(node) => { menuItemRefs.current[index] = node; }}
                          type="button"
                          role="menuitem"
                          aria-current={menuActive ? 'page' : undefined}
                          onClick={() => moveTo(menuItem.href)}
                          onKeyDown={(event) => handleMenuKeyDown(
                            event,
                            index,
                            visibleMenuItems.length,
                            group.id,
                          )}
                          className={cn(
                            'flex min-h-11 w-full items-center gap-3 rounded-lg px-3 py-2 text-left text-sm font-medium transition',
                            menuActive
                              ? 'bg-sidebar-active text-foreground'
                              : 'text-muted-foreground hover:bg-muted hover:text-foreground active:bg-muted',
                          )}
                        >
                          <MenuIcon className="h-4 w-4 shrink-0" aria-hidden="true" />
                          <span className="break-keep whitespace-nowrap">{menuItem.label}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
                <button
                  ref={(node) => { triggerRefs.current[group.id] = node; }}
                  type="button"
                  aria-haspopup="menu"
                  aria-expanded={menuOpen}
                  aria-controls={menuId}
                  aria-current={active ? 'page' : undefined}
                  onClick={() => {
                    if (menuOpen) {
                      closeGroupMenu(group.id);
                    } else {
                      openGroupMenu(group.id, 0);
                    }
                  }}
                  onKeyDown={(event) => handleTriggerKeyDown(event, group.id, visibleMenuItems.length, menuOpen)}
                  className={cn(
                    'flex min-h-11 w-full min-w-0 flex-col items-center justify-center rounded-lg px-1 py-1 text-xs font-medium transition',
                    active || menuOpen ? 'text-foreground' : 'text-muted-foreground active:text-foreground',
                  )}
                >
                  <Icon className={cn('mb-0.5 h-5 w-5', active || menuOpen ? 'text-foreground' : 'text-muted-foreground')} aria-hidden="true" />
                  <span className="max-w-full truncate whitespace-nowrap">{group.label}</span>
                </button>
              </div>
            );
          }

          return (
            <button
              key={group.id}
              type="button"
              aria-current={active ? 'page' : undefined}
              onClick={() => moveTo(group.href)}
              className={cn(
                'flex min-h-11 min-w-0 flex-col items-center justify-center rounded-lg px-1 py-1 text-xs font-medium transition',
                active ? 'text-foreground' : 'text-muted-foreground active:text-foreground',
              )}
            >
              <Icon className={cn('mb-0.5 h-5 w-5', active ? 'text-foreground' : 'text-muted-foreground')} aria-hidden="true" />
              <span className="max-w-full truncate whitespace-nowrap">{group.label}</span>
            </button>
          );
        })}
      </div>
    </nav>
  );
}
