import React from 'react'
import { createRoot } from 'react-dom/client'

import { LiquidGlassShowcase } from './LiquidGlassShowcase'
import './liquid-glass-showcase.css'

const root = document.getElementById('glass-showcase-root')
if (!root) throw new Error('Liquid Glass showcase root element is missing')

createRoot(root).render(<React.StrictMode><LiquidGlassShowcase /></React.StrictMode>)
