// The page an AI app shows in the chat (see app/services/in-chat.ts).
import './older-browsers'
import { QueryClientProvider } from '@tanstack/react-query'
import { createRoot } from 'react-dom/client'

import { queryClient } from './lib'
import { InChat } from './pages/InChat'

createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={queryClient}>
    <InChat />
  </QueryClientProvider>,
)
