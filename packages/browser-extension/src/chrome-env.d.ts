declare namespace chrome {
  namespace runtime {
    interface MessageSender {
      tab?: tabs.Tab
      url?: string
    }
    const lastError: { message?: string } | undefined
    function getURL(path: string): string
    function sendMessage<T = unknown>(message: unknown): Promise<T>
    const onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: MessageSender,
          sendResponse: (response?: unknown) => void,
        ) => boolean | void,
      ): void
    }
  }

  namespace storage {
    const local: {
      get(keys?: string | string[] | Record<string, unknown>): Promise<Record<string, unknown>>
      set(items: Record<string, unknown>): Promise<void>
    }
  }

  namespace tabs {
    interface Tab {
      id?: number
      url?: string
      title?: string
      windowId?: number
    }
    function create(props: { url?: string; active?: boolean }): Promise<Tab>
    function update(tabId: number, props: { active?: boolean }): Promise<Tab>
    function query(queryInfo: { url?: string | string[] }): Promise<Tab[]>
    function remove(tabId: number): Promise<void>
    function sendMessage<T = unknown>(tabId: number, message: unknown): Promise<T>
    const onRemoved: {
      addListener(callback: (tabId: number) => void): void
    }
    const onUpdated: {
      addListener(
        callback: (tabId: number, changeInfo: { url?: string; status?: string }, tab: Tab) => void,
      ): void
    }
  }

  namespace alarms {
    function create(name: string, info: { periodInMinutes: number }): void
    const onAlarm: {
      addListener(callback: (alarm: { name: string }) => void): void
    }
  }
}
