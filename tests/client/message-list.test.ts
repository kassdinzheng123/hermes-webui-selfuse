// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { createPinia, setActivePinia } from 'pinia'
import { defineComponent } from 'vue'

vi.mock('vue-i18n', () => ({
  useI18n: () => ({
    t: (key: string) => key,
  }),
}))

import MessageList from '@/components/hermes/chat/MessageList.vue'
import { useChatStore, type Message, type Session } from '@/stores/hermes/chat'

const MessageItemStub = defineComponent({
  name: 'MessageItem',
  props: {
    message: { type: Object, required: true },
    highlight: { type: Boolean, default: false },
  },
  template: '<div class="stub-message" :data-role="message.role" :data-id="message.id">{{ message.content || message.reasoning }}</div>',
})

function makeSession(messages: Message[]): Session {
  return {
    id: 'session-1',
    title: 'Message list',
    messages,
    createdAt: Date.now(),
    updatedAt: Date.now(),
  }
}

function mountMessageList(messages: Message[]) {
  const chatStore = useChatStore()
  chatStore.activeSessionId = 'session-1'
  chatStore.activeSession = makeSession(messages)

  return mount(MessageList, {
    global: {
      stubs: {
        MessageItem: MessageItemStub,
        Transition: false,
      },
    },
  })
}

describe('MessageList', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  it('hides completed assistant shell messages that have no visible content after thinking placeholders are stripped', () => {
    const wrapper = mountMessageList([
      { id: 'user-1', role: 'user', content: 'inspect repo', timestamp: 1 },
      { id: 'assistant-empty-shell', role: 'assistant', content: '', reasoning: '🤔 reasoning...', timestamp: 2, isStreaming: false },
      { id: 'assistant-answer', role: 'assistant', content: 'done', timestamp: 3 },
    ])

    expect(wrapper.findAll('.stub-message').map(node => node.attributes('data-id'))).toEqual([
      'user-1',
      'assistant-answer',
    ])
  })

  it('keeps assistant messages that have visible reasoning even when body content is empty', () => {
    const wrapper = mountMessageList([
      { id: 'assistant-reasoning', role: 'assistant', content: '', reasoning: 'I checked the repository layout.', timestamp: 1, isStreaming: false },
    ])

    expect(wrapper.findAll('.stub-message').map(node => node.attributes('data-id'))).toEqual([
      'assistant-reasoning',
    ])
  })
})
