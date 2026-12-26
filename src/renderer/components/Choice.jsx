import React from 'react'

export default function Choice({ label, options, value, onChange }) {
  return (
    <div className="theme-picker" role="group" aria-label={label}>
      {options.map(option => (
        <button
          key={option.value}
          className={value === option.value ? 'active' : ''}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  )
}
