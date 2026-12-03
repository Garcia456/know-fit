import { LazyMotion, domAnimation } from 'motion/react';
import { useCallback, useEffect, useState } from 'react';
import { BrowserRouter, Route, Routes, useLocation, useNavigate } from 'react-router';
import { AuthGate } from './auth/AuthGate';
import { AuthProvider, useAuth } from './auth/AuthContext';
import { HistoryDrawer } from './components/HistoryDrawer';
import { OnboardingFlow } from './components/OnboardingFlow';
import { useBackLayer } from './lib/backLayer';
import { writeConversationId } from './lib/conversation';
import { hasOnboardingPending, markOnboardingPending } from './lib/onboarding';
import { isSubpage } from './lib/swipe';
import { PageSwipe } from './components/PageSwipe';
import { TopNav } from './components/TopNav';
import { ChatPage } from './pages/ChatPage';
import { DataPage } from './pages/DataPage';
import { HardSetsPage } from './pages/HardSetsPage';
import { LoginPage } from './pages/LoginPage';
import { ProfilePage } from './pages/ProfilePage';
import { RegisterPage } from './pages/RegisterPage';
import { SettingsPage } from './pages/SettingsPage';
import { StatsPage } from './pages/StatsPage';
import { VerifyEmailPage } from './pages/VerifyEmailPage';

/** 非会话三页路由；会话页常驻在 AppShell 里，不随 tab 切换卸载。 */
export function AppRoutes() {
  return (
    <Routes>
      <Route path="/stats" element={<StatsPage />} />
      <Route path="/stats/hard-sets" element={<HardSetsPage />} />
      <Route path="/data" element={<DataPage />} />
      <Route path="/profile" element={<ProfilePage />} />
      {/* 其它路径（含从二级页返回二级页）不渲染任何一页，免得上一层内容留在屏幕上 */}
      <Route path="*" element={null} />
    </Routes>
  );
}

/** 顶部导航 + 四页 + 历史抽屉。 */
export function AppShell() {
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [resetToken, setResetToken] = useState(0);
  // 每次进入页面开新会话：不接上次留下的 id，历史要从抽屉里主动选
  const [activeConversationId, setActiveConversationId] = useState<string | null>(() => {
    writeConversationId(null);
    return null;
  });
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const chatActive = pathname === '/';
  // 二级页自带返回头，不再显示顶部导航
  const subpage = isSubpage(pathname);

  const onConversationChange = useCallback((id: string | null) => {
    setActiveConversationId(id);
  }, []);

  // 抽屉占一层历史：手机上按返回先关抽屉，不会把页面一起带走（ADR-073 D3）
  useBackLayer(drawerOpen, () => setDrawerOpen(false));

  /** 回到会话页属于顶层互换，不新增历史；本来就在会话页时什么都不做 */
  function goChat() {
    if (chatActive) return;
    navigate('/', { replace: true });
  }

  function newConversation() {
    setDrawerOpen(false);
    writeConversationId(null);
    setActiveConversationId(null);
    setResetToken((n) => n + 1);
    goChat();
  }

  function selectConversation(id: string) {
    setDrawerOpen(false);
    writeConversationId(id);
    setActiveConversationId(id);
    goChat();
  }

  function conversationDeleted(id: string) {
    if (id !== activeConversationId) return;
    writeConversationId(null);
    setActiveConversationId(null);
    setResetToken((n) => n + 1);
    goChat();
  }

  return (
    <LazyMotion features={domAnimation} strict>
      <div className="app-shell">
        {subpage ? null : (
          <TopNav
            onOpenHistory={() => setDrawerOpen(true)}
            onNewConversation={newConversation}
          />
        )}
        <PageSwipe>
          {/* 会话页常驻：切 tab 不卸载，未回复的消息与「思考中」不会丢 */}
          <div className="page-slot" hidden={!chatActive}>
            <ChatPage
              resetToken={resetToken}
              activeConversationId={activeConversationId}
              onConversationChange={onConversationChange}
              active={chatActive}
            />
          </div>
          <AppRoutes />
        </PageSwipe>
        <HistoryDrawer
          open={drawerOpen}
          activeConversationId={activeConversationId}
          onClose={() => setDrawerOpen(false)}
          onSelectConversation={selectConversation}
          onDeleted={conversationDeleted}
          onNewConversation={newConversation}
        />
      </div>
    </LazyMotion>
  );
}

function AppExperience() {
  const { user, setUser } = useAuth();
  const [showOnboarding, setShowOnboarding] = useState(
    () => Boolean(user && (hasOnboardingPending(user.id) || !user.birthday)),
  );

  useEffect(() => {
    if (!user) {
      setShowOnboarding(false);
      return;
    }
    // 生日是必填项；任何缺生日的账号都应补完 onboarding。
    if (!user.birthday) markOnboardingPending(user.id);
    setShowOnboarding(hasOnboardingPending(user.id) || !user.birthday);
  }, [user]);

  if (!user) return null;

  return (
    <>
      <AppShell />
      {showOnboarding ? (
        <OnboardingFlow
          user={user}
          onUserChange={setUser}
          onComplete={() => setShowOnboarding(false)}
        />
      ) : null}
    </>
  );
}

export function App() {
  return (
    <BrowserRouter>
      <AuthProvider>
        <Routes>
          <Route path="/login" element={<LoginPage />} />
          <Route path="/register" element={<RegisterPage />} />
          <Route path="/verify-email" element={<VerifyEmailPage />} />
          <Route
            path="/settings"
            element={
              <LazyMotion features={domAnimation} strict>
                <AuthGate><SettingsPage /></AuthGate>
              </LazyMotion>
            }
          />
          <Route
            path="*"
            element={
              <AuthGate>
                <AppExperience />
              </AuthGate>
            }
          />
        </Routes>
      </AuthProvider>
    </BrowserRouter>
  );
}
