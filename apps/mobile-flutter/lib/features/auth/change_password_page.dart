import 'package:flutter/material.dart';
import '../../core/session_controller.dart';

/// Change the signed-in user's own password. On success the server ends every
/// session; the session controller closes this one and the app returns to the
/// sign-in screen.
class ChangePasswordPage extends StatefulWidget {
  const ChangePasswordPage({super.key, required this.session});
  final SessionController session;

  static const minLength = 8;

  @override
  State<ChangePasswordPage> createState() => _ChangePasswordPageState();
}

class _ChangePasswordPageState extends State<ChangePasswordPage> {
  final _form = GlobalKey<FormState>();
  final _current = TextEditingController();
  final _next = TextEditingController();
  final _confirm = TextEditingController();
  String? _error;
  bool _saving = false;

  @override
  void dispose() {
    _current.dispose();
    _next.dispose();
    _confirm.dispose();
    super.dispose();
  }

  Future<void> _submit() async {
    if (_saving || !_form.currentState!.validate()) return;
    setState(() {
      _saving = true;
      _error = null;
    });
    final problem = await widget.session.changePassword(
      _current.text,
      _next.text,
    );
    if (!mounted) return;
    if (problem == null) {
      Navigator.of(context).pop(true);
      return;
    }
    setState(() {
      _saving = false;
      _error = problem;
    });
  }

  @override
  Widget build(BuildContext context) {
    return Scaffold(
      appBar: AppBar(title: const Text('Change password')),
      body: SafeArea(
        child: Form(
          key: _form,
          child: ListView(
            padding: const EdgeInsets.all(24),
            children: [
              const Text(
                'You will be signed out on every device and sign in again '
                'with the new password.',
              ),
              const SizedBox(height: 24),
              TextFormField(
                key: const Key('current-password'),
                controller: _current,
                enabled: !_saving,
                obscureText: true,
                autofillHints: const [AutofillHints.password],
                decoration: const InputDecoration(
                  labelText: 'Current password',
                ),
                validator: (value) => value == null || value.isEmpty
                    ? 'Enter your current password'
                    : null,
              ),
              const SizedBox(height: 16),
              TextFormField(
                key: const Key('new-password'),
                controller: _next,
                enabled: !_saving,
                obscureText: true,
                autofillHints: const [AutofillHints.newPassword],
                decoration: const InputDecoration(labelText: 'New password'),
                validator: (value) {
                  if (value == null ||
                      value.length < ChangePasswordPage.minLength) {
                    return 'Use at least ${ChangePasswordPage.minLength} characters';
                  }
                  if (value == _current.text) {
                    return 'Choose a password different from the current one';
                  }
                  return null;
                },
              ),
              const SizedBox(height: 16),
              TextFormField(
                key: const Key('confirm-password'),
                controller: _confirm,
                enabled: !_saving,
                obscureText: true,
                decoration: const InputDecoration(
                  labelText: 'Repeat new password',
                ),
                onFieldSubmitted: (_) => _submit(),
                validator: (value) => value != _next.text
                    ? 'The new passwords do not match'
                    : null,
              ),
              if (_error != null) ...[
                const SizedBox(height: 16),
                Text(
                  _error!,
                  style: TextStyle(color: Theme.of(context).colorScheme.error),
                ),
              ],
              const SizedBox(height: 24),
              FilledButton(
                onPressed: _saving ? null : _submit,
                child: Text(_saving ? 'Changing...' : 'Change password'),
              ),
            ],
          ),
        ),
      ),
    );
  }
}
