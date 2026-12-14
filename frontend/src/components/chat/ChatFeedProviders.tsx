// Общий набор Provider'ов ленты и слоя «Отправляется…» (LS-1 доработка, вердикт d257dfcd):
// слой внизу ленты обязан рендерить реплику так же, как её отрисует лента после 'started'
// (контракт Markdown-в-пузыре LocalSendList — «после исхода она не меняет облик»). Раньше слой
// ChatPanel завёртывал только в проект/дерево/сессию, а лента — в полный стек: в детском
// чате реплика с markdown-ссылкой или внешней картинкой в окне отправки рендерилась
// по-взрослому (кликабельная ссылка, загружаемая картинка), а после исхода — по-детски.
// Стек вынесен один раз, чтобы лента и слой не разъезжались снова: новый Provider ленты
// добавляется здесь — и он автоматически доезжает до слоя. Порядок вложенности сохранён
// как в прежней цепочке ChatPanel (для разных контекстов он не важен, но так сверяется
// диффом 1:1 со старым стеком).
import type { ContextType, ReactNode } from 'react';
import {
  ChatProjectContext, ChatTreePathContext, ChatSessionContext, ChatOpenFileContext,
  ChatOpenReaderContext, ChatOpenTaskContext, FalCostContext, GlifCostContext,
  MediaVisibilityContext, SpeakingItemContext, ToolLivenessContext, TeamPlanContext,
  TeamEscalationContext, ChildFeedContext,
} from './contexts';

// Значения типизированы из самих контекстов (ContextType) — типы не разъедутся
// с createContext при добавлении поля.
export interface ChatFeedProviderValues {
  falCostByRequest: ContextType<typeof FalCostContext>;
  glifCostByJob: ContextType<typeof GlifCostContext>;
  mediaVisibility: ContextType<typeof MediaVisibilityContext>;
  project: ContextType<typeof ChatProjectContext>;
  treePath: ContextType<typeof ChatTreePathContext>;
  sessionId: ContextType<typeof ChatSessionContext>;
  openFile: ContextType<typeof ChatOpenFileContext>;
  openReader: ContextType<typeof ChatOpenReaderContext>;
  openTaskAside: ContextType<typeof ChatOpenTaskContext>;
  teamPlan: ContextType<typeof TeamPlanContext>;
  teamEscalation: ContextType<typeof TeamEscalationContext>;
  speakingItem: ContextType<typeof SpeakingItemContext>;
  toolLiveness: ContextType<typeof ToolLivenessContext>;
  // Детская лента (§8 п.5): под true markdown-ссылки рисуются текстом, внешние
  // картинки — подписью alt. В ChatPanel это value={!!childFeedKinds}.
  childFeed: boolean;
}

export function ChatFeedProviders({ values, children }: {
  values: ChatFeedProviderValues;
  children: ReactNode;
}) {
  return (
    <FalCostContext.Provider value={values.falCostByRequest}>
      <GlifCostContext.Provider value={values.glifCostByJob}>
        <MediaVisibilityContext.Provider value={values.mediaVisibility}>
          <ChatProjectContext.Provider value={values.project}>
            <ChatTreePathContext.Provider value={values.treePath}>
              <ChatSessionContext.Provider value={values.sessionId}>
                <ChatOpenFileContext.Provider value={values.openFile}>
                  <ChatOpenReaderContext.Provider value={values.openReader}>
                    <ChatOpenTaskContext.Provider value={values.openTaskAside}>
                      <TeamPlanContext.Provider value={values.teamPlan}>
                        <TeamEscalationContext.Provider value={values.teamEscalation}>
                          <SpeakingItemContext.Provider value={values.speakingItem}>
                            <ToolLivenessContext.Provider value={values.toolLiveness}>
                              <ChildFeedContext.Provider value={values.childFeed}>
                                {children}
                              </ChildFeedContext.Provider>
                            </ToolLivenessContext.Provider>
                          </SpeakingItemContext.Provider>
                        </TeamEscalationContext.Provider>
                      </TeamPlanContext.Provider>
                    </ChatOpenTaskContext.Provider>
                  </ChatOpenReaderContext.Provider>
                </ChatOpenFileContext.Provider>
              </ChatSessionContext.Provider>
            </ChatTreePathContext.Provider>
          </ChatProjectContext.Provider>
        </MediaVisibilityContext.Provider>
      </GlifCostContext.Provider>
    </FalCostContext.Provider>
  );
}
