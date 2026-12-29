/* ConnectRx contact form: posts to /api/contact. Mirrors the GekoPulse demo form behaviour. */
(function () {
  var form = document.getElementById('contact-form');
  if (!form) return;
  var success = document.getElementById('contact-success');
  var errorBox = document.getElementById('contact-error');
  var errorText = document.getElementById('contact-error-text');
  var button = form.querySelector('button[type="submit"]');
  var buttonLabel = button.querySelector('.cf-btn-label');
  var EMAIL_RE = /^[^\s@<>"'`]+@[^\s@<>"'`]+\.[^\s@<>"'`]+$/;

  function showError(message) {
    errorText.textContent = message;
    errorBox.hidden = false;
  }
  function clearError() {
    errorBox.hidden = true;
    errorText.textContent = '';
  }
  function setInvalid(field, invalid) {
    if (invalid) field.setAttribute('aria-invalid', 'true');
    else field.removeAttribute('aria-invalid');
  }

  ['name', 'email', 'company'].forEach(function (n) {
    form.elements[n].addEventListener('input', function () { setInvalid(form.elements[n], false); });
  });

  form.addEventListener('submit', function (e) {
    e.preventDefault();
    clearError();

    var name = form.elements.name;
    var email = form.elements.email;
    var company = form.elements.company;
    var missing = [name, email, company].filter(function (f) { return !f.value.trim(); });
    [name, email, company].forEach(function (f) { setInvalid(f, !f.value.trim()); });
    if (missing.length) {
      showError('Please fill in your name, email, and company.');
      missing[0].focus();
      return;
    }
    if (!EMAIL_RE.test(email.value.trim())) {
      setInvalid(email, true);
      showError('Please enter a valid email address.');
      email.focus();
      return;
    }

    var payload = {
      name: name.value,
      email: email.value,
      company: company.value,
      role: form.elements.role.value,
      team_size: form.elements.team_size.value,
      referral: form.elements.referral.value,
      message: form.elements.message.value,
      website: form.elements.website.value
    };

    button.disabled = true;
    buttonLabel.textContent = 'Sending\u2026';

    fetch('/api/contact', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(function (res) {
      return res.json().catch(function () { return {}; }).then(function (data) {
        if (!res.ok) {
          showError(typeof data.error === 'string' && data.error ? data.error : 'Something went wrong. Please try again.');
          return;
        }
        form.hidden = true;
        success.hidden = false;
        success.focus();
      });
    }).catch(function () {
      showError('Network error. Please check your connection and try again.');
    }).then(function () {
      button.disabled = false;
      buttonLabel.textContent = 'Book a 20-minute walkthrough';
    });
  });
})();
