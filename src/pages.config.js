/**
 * pages.config.js - Page routing configuration
 * 
 * This file is AUTO-GENERATED. Do not add imports or modify PAGES manually.
 * Pages are auto-registered when you create files in the ./pages/ folder.
 * 
 * THE ONLY EDITABLE VALUE: mainPage
 * This controls which page is the landing page (shown when users visit the app).
 * 
 * Example file structure:
 * 
 *   import HomePage from './pages/HomePage';
 *   import Dashboard from './pages/Dashboard';
 *   import Settings from './pages/Settings';
 *   
 *   export const PAGES = {
 *       "HomePage": HomePage,
 *       "Dashboard": Dashboard,
 *       "Settings": Settings,
 *   }
 *   
 *   export const pagesConfig = {
 *       mainPage: "HomePage",
 *       Pages: PAGES,
 *   };
 * 
 * Example with Layout (wraps all pages):
 *
 *   import Home from './pages/Home';
 *   import Settings from './pages/Settings';
 *   import __Layout from './Layout.jsx';
 *
 *   export const PAGES = {
 *       "Home": Home,
 *       "Settings": Settings,
 *   }
 *
 *   export const pagesConfig = {
 *       mainPage: "Home",
 *       Pages: PAGES,
 *       Layout: __Layout,
 *   };
 *
 * To change the main page from HomePage to Dashboard, use find_replace:
 *   Old: mainPage: "HomePage",
 *   New: mainPage: "Dashboard",
 *
 * The mainPage value must match a key in the PAGES object exactly.
 */
import AISignals from './pages/AISignals';
import AdminDashboard from './pages/AdminDashboard';
import Alerts from './pages/Alerts';
import AutoTrading from './pages/AutoTrading';
import Backtesting from './pages/Backtesting';
import Committee from './pages/Committee'; // LOCAL CHANGE: agent committee, phase 3
import StrategyLab from './pages/StrategyLab'; // LOCAL CHANGE: strategy lab
import ExchangeSettings from './pages/ExchangeSettings';
import Home from './pages/Home';
import Insights from './pages/Insights';
import TradeHistory from './pages/TradeHistory';
import Security from './pages/Security';
import Trading from './pages/Trading';
import MissionControl from './pages/MissionControl';
import Strategies from './pages/Strategies';
import SignalTests from './pages/SignalTests';
import RiskControls from './pages/RiskControls';
import Exchanges from './pages/Exchanges';
import Workbench from './pages/Workbench'; // V7 strategy workbench
import Deployments from './pages/Deployments'; // V7 paper deployments
import Safety from './pages/Safety'; // V7 risk and kill switch
import ExchangeKeys from './pages/ExchangeKeys'; // V7 Binance test exchange key and order check
import StrategyBuilder from './pages/StrategyBuilder'; // V7 user-built rule strategies
import __Layout from './Layout.jsx';


export const PAGES = {
    "AISignals": AISignals,
    "AdminDashboard": AdminDashboard,
    "Alerts": Alerts,
    "AutoTrading": AutoTrading,
    "Backtesting": Backtesting,
    "Committee": Committee,
    "StrategyLab": StrategyLab,
    "ExchangeSettings": ExchangeSettings,
    "Home": Home,
    "Insights": Insights,
    "TradeHistory": TradeHistory,
    "Security": Security,
    "Trading": Trading,
    "MissionControl": MissionControl,
    "Strategies": Strategies,
    "SignalTests": SignalTests,
    "RiskControls": RiskControls,
    "Exchanges": Exchanges,
    "Workbench": Workbench,
    "Deployments": Deployments,
    "Safety": Safety,
    "ExchangeKeys": ExchangeKeys,
    "StrategyBuilder": StrategyBuilder,
}

export const pagesConfig = {
    mainPage: "Home",
    Pages: PAGES,
    Layout: __Layout,
};