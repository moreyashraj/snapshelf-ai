/**
 * SnapShelf AI — Landing Page Application Script
 * Handles interactivity:
 * - Direct hash navigation / smooth scroll (e.g. #pricing from dashboard)
 * - Firebase Auth state detection (swapping Sign In/Get Started -> Studio Dashboard when logged in)
 * - Before/After Comparison Slider
 * - Pricing Toggle (Monthly / Annual)
 * - FAQ Accordion
 * - Showcase Category Filters
 * - Demo Modal
 * - Mobile Navigation Toggle
 * - Scroll Reveal Observer
 */

import { onAuthStateChanged } from 'firebase/auth';
import { auth } from './firebase-config.js';

let isLandingPageInitialized = false;

function initLandingPageApp() {
  if (isLandingPageInitialized) return;
  isLandingPageInitialized = true;

  initHashNavigation();
  initAuthNavbarState();
  initBeforeAfterSlider();
  initHeaderScroll();
  initPricingToggle();
  initFaqAccordion();
  initShowcaseFilters();
  initDemoModal();
  initMobileMenu();
  initScrollObserver();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initLandingPageApp);
} else {
  initLandingPageApp();
}

/* 0. Hash Anchor Smooth Scrolling & Visibility */
function initHashNavigation() {
  const scrollToCurrentHash = () => {
    const hash = window.location.hash;
    if (hash && hash.length > 1) {
      const targetElement = document.querySelector(hash);
      if (targetElement) {
        // Ensure element and its inner elements are made visible immediately
        targetElement.style.opacity = '1';
        targetElement.style.transform = 'translateY(0)';
        
        const childAnimElements = targetElement.querySelectorAll('.glass-card, .section-header, .pricing-card, .feature-card, .faq-item');
        childAnimElements.forEach((el) => {
          el.style.opacity = '1';
          el.style.transform = 'translateY(0)';
        });

        // Smooth scroll to target
        targetElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
    }
  };

  // Run on initial page load with rapid & fallback timeouts for reliable DOM painting
  if (window.location.hash) {
    setTimeout(scrollToCurrentHash, 60);
    setTimeout(scrollToCurrentHash, 300);
  }

  window.addEventListener('hashchange', scrollToCurrentHash);

  // Smooth scroll intercept for in-page anchors
  document.querySelectorAll('a[href^="#"]').forEach((anchor) => {
    anchor.addEventListener('click', (e) => {
      const href = anchor.getAttribute('href');
      if (href && href.length > 1 && href !== '#hero') {
        const target = document.querySelector(href);
        if (target) {
          e.preventDefault();
          target.scrollIntoView({ behavior: 'smooth', block: 'start' });
          history.pushState(null, '', href);
        }
      }
    });
  });
}

/* 1. Firebase Auth State Detection for Header & CTA Links */
function initAuthNavbarState() {
  const navActionsContainer = document.querySelector('.nav-actions');
  const heroStartBtn = document.getElementById('heroStartFreeBtn');
  const planStarterBtn = document.getElementById('planStarterBtn');
  const planProBtn = document.getElementById('planProBtn');

  onAuthStateChanged(auth, (user) => {
    if (user) {
      console.log(`[SnapShelf AI] User is authenticated: ${user.email}. Updating landing UI to authenticated state.`);

      // Update Header Navigation Actions
      if (navActionsContainer) {
        navActionsContainer.innerHTML = `
          <a href="/dashboard.html" class="btn btn-primary btn-sm" id="headerStudioBtn" style="gap: 6px;">
            <span>Go to Studio</span>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
              <path d="M5 12h14M12 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"/>
            </svg>
          </a>
        `;
      }

      // Update Hero Section CTA
      if (heroStartBtn) {
        heroStartBtn.href = '/dashboard.html';
        heroStartBtn.innerHTML = `
          Open Studio Dashboard
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <path d="M5 12h14M12 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        `;
      }

      // Update Pricing Cards CTAs for Authenticated Users
      if (planStarterBtn) {
        planStarterBtn.href = '/dashboard.html';
        planStarterBtn.textContent = 'Current Free Plan (Studio)';
      }

      if (planProBtn) {
        planProBtn.href = '/dashboard.html';
        planProBtn.textContent = 'Return to Studio Dashboard';
      }
    } else {
      // Reset to unauthenticated header state
      if (navActionsContainer) {
        navActionsContainer.innerHTML = `
          <a href="/login.html" class="btn btn-ghost btn-sm" id="signInBtn">Sign In</a>
          <a href="/signup.html" class="btn btn-primary btn-sm" id="getStartedNavBtn">Get Started</a>
        `;
      }

      if (heroStartBtn) {
        heroStartBtn.href = '/signup.html';
        heroStartBtn.innerHTML = `
          Start Free Trial
          <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
            <path d="M5 12h14M12 5l7 7-7 7" stroke-linecap="round" stroke-linejoin="round"/>
          </svg>
        `;
      }

      if (planStarterBtn) {
        planStarterBtn.href = '/signup.html';
        planStarterBtn.textContent = 'Start Free Trial';
      }

      if (planProBtn) {
        planProBtn.href = '/signup.html';
        planProBtn.textContent = 'Get Started with Pro';
      }
    }
  });
}

/* 2. Before / After Comparison Slider */
function initBeforeAfterSlider() {
  const container = document.getElementById('heroComparison');
  const beforeWrapper = document.getElementById('beforeWrapper');
  const sliderHandle = document.getElementById('sliderHandle');

  if (!container || !beforeWrapper || !sliderHandle) return;

  let isDragging = false;

  const updateSliderPosition = (x) => {
    const rect = container.getBoundingClientRect();
    let position = ((x - rect.left) / rect.width) * 100;

    // Clamp between 5% and 95%
    if (position < 5) position = 5;
    if (position > 95) position = 95;

    beforeWrapper.style.width = `${position}%`;
    sliderHandle.style.left = `${position}%`;
  };

  // Mouse events
  sliderHandle.addEventListener('mousedown', (e) => {
    isDragging = true;
    e.preventDefault();
  });

  window.addEventListener('mouseup', () => {
    isDragging = false;
  });

  container.addEventListener('mousemove', (e) => {
    if (!isDragging) return;
    updateSliderPosition(e.clientX);
  });

  // Touch events for mobile
  sliderHandle.addEventListener('touchstart', () => {
    isDragging = true;
  });

  window.addEventListener('touchend', () => {
    isDragging = false;
  });

  container.addEventListener('touchmove', (e) => {
    if (!isDragging) return;
    if (e.touches.length > 0) {
      updateSliderPosition(e.touches[0].clientX);
    }
  });

  // Click on container to jump slider
  container.addEventListener('click', (e) => {
    updateSliderPosition(e.clientX);
  });
}

/* 3. Header Glass Scroll Effect */
function initHeaderScroll() {
  const header = document.getElementById('mainHeader');
  if (!header) return;

  window.addEventListener('scroll', () => {
    if (window.scrollY > 40) {
      header.classList.add('header-scrolled');
    } else {
      header.classList.remove('header-scrolled');
    }
  });
}

/* 4. Pricing Toggle (Monthly vs Yearly) */
function initPricingToggle() {
  const switchElement = document.getElementById('pricingSwitch');
  const labelMonthly = document.getElementById('labelMonthly');
  const labelYearly = document.getElementById('labelYearly');

  const priceStarter = document.getElementById('priceStarter');
  const pricePro = document.getElementById('pricePro');
  const priceBusiness = document.getElementById('priceBusiness');

  if (!switchElement || !priceStarter || !pricePro || !priceBusiness) return;

  let isYearly = false;

  const updatePrices = () => {
    if (isYearly) {
      switchElement.classList.add('yearly');
      if (labelMonthly) labelMonthly.classList.remove('active');
      if (labelYearly) labelYearly.classList.add('active');

      priceStarter.innerHTML = '$15 <span class="plan-period">/ mo</span>';
      pricePro.innerHTML = '$39 <span class="plan-period">/ mo</span>';
      priceBusiness.innerHTML = '$119 <span class="plan-period">/ mo</span>';
    } else {
      switchElement.classList.remove('yearly');
      if (labelMonthly) labelMonthly.classList.add('active');
      if (labelYearly) labelYearly.classList.remove('active');

      priceStarter.innerHTML = '$19 <span class="plan-period">/ mo</span>';
      pricePro.innerHTML = '$49 <span class="plan-period">/ mo</span>';
      priceBusiness.innerHTML = '$149 <span class="plan-period">/ mo</span>';
    }
  };

  switchElement.addEventListener('click', () => {
    isYearly = !isYearly;
    updatePrices();
  });
}

/* 5. FAQ Accordion */
function initFaqAccordion() {
  const faqItems = document.querySelectorAll('.faq-item');

  faqItems.forEach((item) => {
    const questionBtn = item.querySelector('.faq-question');
    if (!questionBtn) return;

    questionBtn.addEventListener('click', () => {
      const isActive = item.classList.contains('active');

      // Close all other items
      faqItems.forEach((other) => other.classList.remove('active'));

      // Toggle current item
      if (!isActive) {
        item.classList.add('active');
      }
    });
  });
}

/* 6. Showcase Category Filters */
function initShowcaseFilters() {
  const filterBtns = document.querySelectorAll('.filter-btn');
  const showcaseCards = document.querySelectorAll('.showcase-card');

  filterBtns.forEach((btn) => {
    btn.addEventListener('click', () => {
      const category = btn.getAttribute('data-category');

      filterBtns.forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');

      showcaseCards.forEach((card) => {
        const cardCategory = card.getAttribute('data-category');
        if (category === 'all' || cardCategory === category) {
          card.style.display = 'block';
          card.style.opacity = '0';
          setTimeout(() => { card.style.opacity = '1'; }, 50);
        } else {
          card.style.display = 'none';
        }
      });
    });
  });
}

/* 7. Demo Video Modal */
function initDemoModal() {
  const openBtn = document.getElementById('openDemoBtn');
  const modalOverlay = document.getElementById('demoModal');
  const closeBtn = document.getElementById('closeDemoBtn');

  if (!openBtn || !modalOverlay || !closeBtn) return;

  openBtn.addEventListener('click', (e) => {
    e.preventDefault();
    modalOverlay.classList.add('active');
  });

  closeBtn.addEventListener('click', () => {
    modalOverlay.classList.remove('active');
  });

  modalOverlay.addEventListener('click', (e) => {
    if (e.target === modalOverlay) {
      modalOverlay.classList.remove('active');
    }
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape' && modalOverlay.classList.contains('active')) {
      modalOverlay.classList.remove('active');
    }
  });
}

/* 8. Mobile Navigation Toggle */
function initMobileMenu() {
  const mobileBtn = document.getElementById('mobileMenuBtn');
  const navMenu = document.getElementById('navMenu');

  if (!mobileBtn || !navMenu) return;

  mobileBtn.addEventListener('click', () => {
    navMenu.classList.toggle('mobile-open');
  });

  // Close menu when link clicked
  const navLinks = navMenu.querySelectorAll('a');
  navLinks.forEach((link) => {
    link.addEventListener('click', () => {
      navMenu.classList.remove('mobile-open');
    });
  });
}

/* 9. Scroll Reveal Observer */
function initScrollObserver() {
  const observerOptions = {
    threshold: 0.1,
    rootMargin: '0px 0px -50px 0px'
  };

  const observer = new IntersectionObserver((entries) => {
    entries.forEach((entry) => {
      if (entry.isIntersecting) {
        entry.target.style.opacity = '1';
        entry.target.style.transform = 'translateY(0)';
        observer.unobserve(entry.target);
      }
    });
  }, observerOptions);

  const animateElements = document.querySelectorAll('.glass-card, .section-header, .feature-card, .step-card, .testimonial-card, .pricing-card, .faq-item');
  
  animateElements.forEach((el) => {
    // If element is inside the targeted hash section, let initHashNavigation handle it or show it directly
    if (window.location.hash && el.closest(window.location.hash)) {
      el.style.opacity = '1';
      el.style.transform = 'translateY(0)';
    } else {
      el.style.opacity = '0';
      el.style.transform = 'translateY(24px)';
      el.style.transition = 'opacity 0.6s ease, transform 0.6s ease';
      observer.observe(el);
    }
  });
}
