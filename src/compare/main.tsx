import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import '../index.css'
import Compare from './Compare.tsx'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Compare />
  </StrictMode>,
)
